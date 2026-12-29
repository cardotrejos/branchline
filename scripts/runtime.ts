import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as Cause from 'effect/Cause'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import {execFile,spawn,type SpawnOptions} from 'node:child_process'
import {promisify} from 'node:util'

export const stateDir=process.env.BRANCHLINE_HOME || '.branchline'
export const asError=(cause:unknown)=>cause instanceof Error?cause:new Error('Operation failed.',{cause})
export const attempt=<A>(run:()=>A)=>Effect.try({try:run,catch:asError})
export const io=<A>(run:(signal:AbortSignal)=>PromiseLike<A>)=>Effect.tryPromise({try:run,catch:asError})
export const missing=(error:Error)=>(error as NodeJS.ErrnoException).code==='ENOENT'
export const required=(condition:unknown,message:string)=>condition?Effect.void:Effect.fail(Error(message))

// Keep a single interruptible root for each command. Defects and typed failures
// both set a nonzero exit code. Don't dump request objects or credentials.
export function runCli<A,E>(program:Effect.Effect<A,E>){
  NodeRuntime.runMain(program.pipe(Effect.catchCause(cause=>{
    if(Cause.hasInterruptsOnly(cause))return Effect.failCause(cause)
    process.exitCode=1
    return Console.error(asError(Cause.squash(cause)).message)
  })))
}

const execute=promisify(execFile)
export const capture=(command:string,args:string[],maxBuffer=4*1024*1024,env:NodeJS.ProcessEnv={})=>
  io(signal=>execute(command,args,{encoding:'utf8',maxBuffer,timeout:55_000,signal,
    env:{...process.env,...env,WRANGLER_HIDE_BANNER:'true',WRANGLER_SEND_METRICS:'false'}})).pipe(
    Effect.map(({stdout})=>stdout))

// npm spawns a shell and test processes. Own the POSIX process group so
// interrupting a preview cannot leave its browser or local Worker running.
export function childExit(command:string,args:string[],{timeout,...options}:SpawnOptions={}){
  const grouped=process.platform!=='win32'
  const wait=Effect.callback<{code:number|null;signal:NodeJS.Signals|null},Error>(resume=>{
    const child=spawn(command,args,{stdio:'inherit',...options,detached:grouped})
    child.once('error',error=>resume(Effect.fail(error)))
    child.once('close',(code,signal)=>resume(Effect.succeed({code,signal})))
    return Effect.gen(function*(){
      if(!child.pid||child.exitCode!==null||child.signalCode!==null)return
      if(!grouped){child.kill();return}
      const group=-child.pid
      const signal=(value:NodeJS.Signals|0)=>{
        try{return process.kill(group,value)}catch{return false}
      }
      if(!signal('SIGTERM'))return
      for(let n=0;n<40;n++){
        yield* Effect.sleep(100)
        if(!signal(0))return
      }
      signal('SIGKILL')
    })
  })
  return timeout?wait.pipe(Effect.timeout(timeout)):wait
}
