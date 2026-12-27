import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import {readFile} from 'node:fs/promises'
import {pairedPreview,previewMode,runPreview} from './distribute.ts'
import {createEngine} from '../shared/engine.ts'
import {attempt,io,required,runCli} from './runtime.ts'

runCli(Effect.gen(function*(){
  const flags=process.argv.slice(2)
  yield* required(!flags.length||flags.length===1&&['--baseline','--balanced','--compare-preview'].includes(flags[0]),
    'Choose --baseline, --balanced or --compare-preview.')
  const binary=yield* io(signal=>readFile('shared/engine.wasm',{signal}))
  const engine=yield* attempt(()=>createEngine(new WebAssembly.Module(binary)))
  const report=yield* (flags.includes('--compare-preview')?pairedPreview(engine):runPreview(engine,previewMode(flags)))
  yield* Console.log('BRANCHLINE_PREVIEW_V1='+JSON.stringify(report))
  yield* required(report.suites.every(s=>s.state==='passed'),'One or more preview suites failed.')
}))
