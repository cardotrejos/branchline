import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import {build} from 'esbuild'
import {copyFile,mkdir,rm} from 'node:fs/promises'
import {io,runCli} from './runtime.ts'

// The same ESM and compiled Blood module go to workerd in tests and to Alchemy.
// Keep this directory separate from the browser assets and private profile.
const bundle=Effect.fn('ci.bundle')(function*(entry:string,dir:string){
  yield* io(()=>rm(dir,{recursive:true,force:true}))
  yield* io(()=>mkdir(dir,{recursive:true}))
  yield* io(()=>build({
    entryPoints:[entry],outfile:dir+'/index.js',bundle:true,
    platform:'browser',format:'esm',target:'es2023',conditions:['workerd','worker'],
    minify:true,legalComments:'none',external:['node:*','cloudflare:*'],
    plugins:[{name:'blood',setup(builder){
      builder.onResolve({filter:/\/engine\.wasm$/},()=>({path:'./engine.wasm',external:true}))
    }}]
  }))
  yield* io(()=>copyFile('shared/engine.wasm',dir+'/engine.wasm'))
})

runCli(Effect.gen(function*(){
  yield* Effect.all([bundle('worker/index.ts','.output/worker'),bundle('worker/runner.ts','.output/runner/worker')],{concurrency:2})
  yield* Console.log('Worker and Blood policy packaged for Alchemy.')
}))
