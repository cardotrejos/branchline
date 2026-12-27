import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import {readFile} from 'node:fs/promises'
import {distributedPreview,pairedPreview} from './distribute.ts'
import {createEngine} from '../shared/engine.ts'
import {attempt,io,required,runCli} from './runtime.ts'
import {runSuites} from './suites.ts'

runCli(Effect.gen(function*(){
  const balanced=process.argv.includes('--balanced')
  const compare=process.argv.includes('--compare-preview')
  const report=yield* (balanced||compare?Effect.gen(function*(){
    const binary=yield* io(()=>readFile('shared/engine.wasm'))
    return yield* (compare?pairedPreview:distributedPreview)(yield* attempt(()=>createEngine(new WebAssembly.Module(binary))))
  }):runSuites())
  yield* Console.log('BRANCHLINE_PREVIEW_V1='+JSON.stringify(report))
  yield* required(report.suites.every(s=>s.state==='passed'),'One or more preview suites failed.')
}))
