import * as Effect from 'effect/Effect'
import {copyFile,mkdir} from 'node:fs/promises'
import {dirname} from 'node:path'
import axe from 'axe-core'
import {surfaceOf,type WebContext,type WebScreen} from '@e2e-dev/web/engine'
import {step} from './runtime.ts'

// Run the same axe rules in the document under test. Only violations cross
// the evaluation boundary, so a report never has to serialize DOM nodes.
export const audit=Effect.fn('test.audit')(function*(screen:WebScreen,scope='document',runOnly?:axe.RunOptions['runOnly']){
  const target=scope==='document'?'document':JSON.stringify(scope)
  const options=JSON.stringify({runOnly,resultTypes:['violations']})
  const raw=yield* step(()=>screen.evaluate<string>(
    '() => { '+axe.source+'\nreturn window.axe.run('+target+','+options+').then(r=>JSON.stringify(r.violations)) }'))
  return {violations:JSON.parse(raw) as axe.Result[]}
})

export const captureImage=Effect.fn('test.capture')(function*(source:Pick<WebScreen,'screenshot'>|{screenshot():Promise<string>},path:string){
  const temporary=yield* step(()=>source.screenshot())
  yield* step(()=>mkdir(dirname(path),{recursive:true}))
  yield* step(()=>copyFile(temporary,path))
})

export function surface(context:WebContext){
  const live=surfaceOf(context)
  if(!live)throw Error('Expected a live Chromium context.')
  return live
}
