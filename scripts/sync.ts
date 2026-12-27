import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import {admin,destination} from './owner.ts'
import {required,runCli} from './runtime.ts'

runCli(Effect.gen(function*(){
  yield* required(process.argv.slice(2).every(arg=>arg==='--full'),'Use npm run sync or npm run sync -- --full.')
  const origin=yield* destination()
  yield* admin(origin,'/admin/github/sync',{full:process.argv.includes('--full')})
  yield* Console.log('Cloudflare accepted the refresh. View progress in Settings or run npm run status.')
}))
