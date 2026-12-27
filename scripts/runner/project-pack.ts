import {text} from 'node:stream/consumers'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import * as Console from 'effect/Console'
import {strict} from '../../shared/model.ts'
import {recipe} from '../../shared/project-ci.ts'
import {io,runCli} from '../runtime.ts'
import {collectOutput} from './project-files.ts'

runCli(Effect.gen(function*(){
  const plan=yield* S.decodeUnknownEffect(S.fromJsonString(recipe),strict)(yield* io(()=>text(process.stdin)))
  const output=yield* collectOutput('/workspace/source',plan)
  yield* Console.log(JSON.stringify(output))
}))
