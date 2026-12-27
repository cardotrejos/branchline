import * as Effect from 'effect/Effect'
import * as Cause from 'effect/Cause'
import {rpc} from './common'

// The CI channels exchange plain records. Release workerd's RPC handle as
// soon as the record arrives. No live capability may leave this boundary.
export const rpcData=<A>(invoke:()=>PromiseLike<A>)=>Effect.scoped(Effect.acquireRelease(
  rpc(invoke),value=>Effect.sync(()=>{
    if(value&&typeof value==='object'&&Symbol.dispose in value)(value as Disposable)[Symbol.dispose]()
  }),{interruptible:true}))

export const fail=(message:string)=>Effect.fail(new PipelineError(message))
export class PipelineError extends Error {}
export const requireCI=(value:unknown,message:string)=>value?Effect.void:fail(message)
export const workspace='/workspace/source'
export const tools='/opt/release'
export const cleanEnv={CI:'true',HOME:'/home/node',LANG:'C.UTF-8',PLAYWRIGHT_BROWSERS_PATH:'/opt/chromium',
  WRANGLER_SEND_METRICS:'false',WRANGLER_HIDE_BANNER:'true',npm_config_cache:'/opt/cache',NO_COLOR:'1'}
export const decode=(raw:string)=>Effect.try(()=>JSON.parse(raw) as unknown)
export const messageFor=(cause:Cause.Cause<unknown>)=>{
  const error=Cause.squash(cause)
  return error instanceof PipelineError?error.message:'The cloud runner was interrupted. Check the runner and retry.'
}

type CommandOptions={env?:Record<string,string>;cwd?:string;user?:string;input?:string}
// Only the direct git invocation receives a short-lived repository credential.
// No deployer environment is ever inherited by a build or a test process.
export const execute=Effect.fn('ci.exec')(function*(container:Container,argv:string[],options:CommandOptions={}){
  const {env=cleanEnv,cwd=workspace,user='node',input}=options
  const process=yield* Effect.tryPromise({
    try:signal=>container.exec(argv,{env,cwd,user,signal,...(input?{stdin:new Response(input).body!}:{})}),
    catch:()=>new PipelineError('Could not start '+argv[0]+' in the Linux container.')
  })
  const output=yield* rpc(()=>process.output()).pipe(
    Effect.mapError(()=>new PipelineError('Lost the Linux process for '+argv[0]+'.')),
    Effect.onInterrupt(()=>Effect.sync(()=>process.kill(9))))
  return {ok:output.exitCode===0,code:output.exitCode,stdout:new TextDecoder().decode(output.stdout),
    stderr:new TextDecoder().decode(output.stderr)}
},task=>task.pipe(Effect.timeout('5 minutes')))

export const isolated=Effect.fn('ci.isolate')(function*<A,E>(instance:Container|undefined,work:(c:Container)=>Effect.Effect<A,E>){
    if(!instance||instance.running)return yield* fail('Expected a fresh Linux instance.')
    const container=yield* Effect.acquireRelease(Effect.sync(()=>{
      instance.start({enableInternet:true})
      return instance
    }),c=>rpc(()=>c.destroy()).pipe(Effect.ignore))
    yield* rpc(()=>container.setInactivityTimeout(360_000)).pipe(
      Effect.mapError(()=>new PipelineError('Could not set the Linux container lifetime.')))
    return yield* work(container)
  },Effect.scoped)
