import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {build} from 'vite'
import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import * as Console from 'effect/Console'
import {publicValue,localURL,admin} from './owner.ts'
import {cachedSnapshot} from './github.ts'
import {attempt,io,required,runCli} from './runtime.ts'

const env={...process.env,WRANGLER_HIDE_BANNER:'true',WRANGLER_SEND_METRICS:'false'}
const child=(bin:string,args:string[])=>Effect.acquireRelease(
  attempt(()=>spawn(bin,args,{cwd:'cloudflare',stdio:'inherit',env})),
  task=>Effect.sync(()=>{if(task.exitCode===null)task.kill()}))
const ready=io(signal=>fetch(localURL+'/health',{signal})).pipe(
  Effect.flatMap(r=>required(r.ok,'Worker is starting.')),
  Effect.retry({times:79,schedule:Schedule.spaced(200)}))

runCli(Effect.gen(function*(){
  // Development has a separate watch directory from verified release assets.
  const publicKey=yield* publicValue()
  const buildConfig={outDir:'.branchline/web',emptyOutDir:true}
  yield* io(()=>build({build:buildConfig}))
  const server=yield* child('../node_modules/.bin/cf',['dev','--mode','watch','--',
    '--persist-to','../.branchline/.wrangler/state',
    '--ip','127.0.0.1','--port',new URL(localURL).port,'--var','DEV_ONLY:true','--var','OWNER_KEY:'+publicKey])
  const exited=io(signal=>once(server,'exit',{signal})).pipe(
    Effect.flatMap(([code])=>required(code===0,'cf dev exited before shutdown.')))
  const serve=Effect.gen(function*(){
    yield* Effect.acquireRelease(io(()=>build({build:{...buildConfig,watch:{},emptyOutDir:false}})),
      web=>'close' in web?io(()=>web.close()).pipe(Effect.ignore):Effect.void).pipe(
        Effect.flatMap(web=>required('close' in web,'Unable to start the local asset watcher.')))
    yield* ready
    const saved=yield* cachedSnapshot()
    if(saved)yield* admin(localURL,'/admin/import',saved).pipe(
      Effect.catch(error=>Console.error('Local snapshot not imported.',error.message)))
    yield* Console.log('Local dashboard at '+localURL)
    return yield* Effect.never
  })
  yield* Effect.raceFirst(serve,exited)
}).pipe(Effect.scoped))
