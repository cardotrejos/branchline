import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import {attempt,runCli} from '../runtime.ts'
import {pack} from './transfer.ts'

runCli(Effect.gen(function*(){
  yield* attempt(()=>process.chdir('/workspace/source'))
  yield* Console.log(JSON.stringify(yield* pack()))
}))
