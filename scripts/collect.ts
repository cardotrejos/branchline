import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import {writeFile,rename,rm} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {checkArchive} from '../shared/model.ts'
import {admin,destination} from './owner.ts'
import {attempt,io,runCli,stateDir} from './runtime.ts'

runCli(Effect.gen(function*(){
  const origin=yield* destination()
  const data=yield* admin(origin,'/admin/export')
  const {imported}=yield* attempt(()=>checkArchive(data))
  if(!imported)return yield* Effect.fail(Error('Connect the GitHub App in Settings before exporting a preview.'))
  const path=stateDir+'/workspace.json'
  const temporary=path+'.'+randomUUID()
  yield* Effect.acquireUseRelease(Effect.succeed(temporary),
    file=>io(signal=>writeFile(file,JSON.stringify(imported),{signal,flag:'wx',mode:0o600})).pipe(
      Effect.andThen(io(()=>rename(file,path)))),
    file=>io(()=>rm(file,{force:true})).pipe(Effect.ignore))
  yield* Console.log('Saved a local preview of '+imported.projects.length+' synced projects.')
}))
