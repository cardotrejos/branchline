import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import {admin,destination,localURL} from './owner.ts'
import {required,runCli} from './runtime.ts'

runCli(Effect.gen(function*(){
  const origin=yield* destination()
  const status=yield* admin(origin,'/admin/status')
  yield* Console.log({origin,...status})
  yield* required(origin===localURL||!status.local,'Unexpected development mode.')
  yield* required(status.git!=='unavailable','Git storage is unavailable.')
}))
