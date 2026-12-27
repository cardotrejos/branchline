import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import * as S from 'effect/Schema'
import {previewReport,suites,strict} from '../shared/model.ts'
import {childExit} from './runtime.ts'

// Each suite has its own local Worker, profile and ports. All three are
// ready together. A failure must not interrupt the remaining measurements.
export const runSuites=Effect.fn('preview.suites')(function*(silent=false){
  const epoch=Date.now()
  const start=performance.now()
  const now=()=>Math.max(0,Math.round(performance.now()-start))
  const results=yield* Effect.forEach(suites,name=>Effect.gen(function*(){
    const startMs=now()
    const passed=yield* childExit('npm',['run',name],{timeout:220_000,stdio:silent?'ignore':'inherit'}).pipe(
      Effect.match({onFailure:()=>false,onSuccess:result=>result.code===0}))
    const elapsedMs=now()-startMs
    if(!silent)yield* Console.log(name+(passed?' passed in ':' failed after ')+(elapsedMs/1000).toFixed(1)+'s')
    return {name,state:passed?'passed':'failed',readyMs:0,startMs,elapsedMs}
  }),{concurrency:2})
  return yield* S.decodeUnknownEffect(previewReport,strict)({version:1,epoch,suites:results})
})
