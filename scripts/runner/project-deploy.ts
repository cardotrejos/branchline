import {text} from 'node:stream/consumers'
import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import * as S from 'effect/Schema'
import {publishProject} from '../../infra/project.ts'
import {strict} from '../../shared/model.ts'
import {projectPayload,projectTicket} from '../../shared/project-ci.ts'
import {io,required,runCli} from '../runtime.ts'

const input=S.fromJsonString(S.Struct({run:projectTicket,output:projectPayload}))
runCli(Effect.gen(function*(){
  const raw=yield* io(()=>text(process.stdin))
  yield* required(raw.length<8*1024*1024,'Project transfer too large.')
  const {run,output}=yield* S.decodeUnknownEffect(input,strict)(raw)
  const receipt=yield* publishProject(run,output,process.argv[2]==='apply')
  yield* Console.log(JSON.stringify(receipt??{plan:'verified'}))
}))
