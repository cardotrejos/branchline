import {readFile} from 'node:fs/promises'
import * as Effect from 'effect/Effect'
import {checkGithub,decodeSnapshot} from '../shared/model.ts'
import {attempt,io,stateDir} from './runtime.ts'

// Optional, explicitly exported local preview data. Never runs a provider client.
export const cachedSnapshot=Effect.fn('preview.cachedSnapshot')(function*(){
  return yield* io(()=>readFile(stateDir+'/workspace.json','utf8')).pipe(
    Effect.flatMap(raw=>attempt(()=>checkGithub(decodeSnapshot(JSON.parse(raw))))),
    Effect.orElseSucceed(()=>null))
})
