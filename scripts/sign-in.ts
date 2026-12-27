import * as Effect from 'effect/Effect'
import {openWorkspace} from './open-workspace.ts'
import {endpoint} from './owner.ts'
import {runCli} from './runtime.ts'

runCli(Effect.gen(function*(){
  yield* openWorkspace(yield* endpoint(),process.argv.includes('--code'))
}))
