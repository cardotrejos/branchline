import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import type {Engine} from '../shared/engine.ts'
import {suites} from '../shared/model.ts'
import {casesDigest,listCases,measure,schedule,weights,type Mode} from './distribute.ts'
import {releaseDigest} from './artifact.ts'
import {flag} from './profile.ts'
import {required} from './runtime.ts'

export function median(values:number[]){
  const sorted=values.slice().sort((a,b)=>a-b)
  const i=Math.floor(sorted.length/2)
  return sorted.length%2?sorted[i]:(sorted[i-1]+sorted[i])/2
}
type Inputs={commit:string;fingerprint:string;dirty:boolean}
export const benchmark=Effect.fn('ci.benchmark')(function*(engine:Engine,args:string[],json:boolean,
    inspect:()=>Effect.Effect<Inputs,Error>){
  const pairs=Number(flag(args,'pairs')??'5')
  yield* required(Number.isSafeInteger(pairs)&&pairs>=1&&pairs<=10,'Use 1 to 10 matched pairs.')
  const before=yield* inspect()
  const bundle=yield* releaseDigest()
  yield* required(bundle,'Prepare the candidate with npm run build before benchmarking.')
  const expected=yield* listCases()
  const proof=casesDigest(expected)
  const warm=yield* measure(engine,'baseline',expected,undefined,json)
  yield* required(warm.passed&&warm.coverage,'Warm-up failed. Check the preview and Playwright inventory.')
  const estimates=weights
  const preflight=yield* measure(engine,'balanced',expected,estimates,json)
  yield* required(preflight.passed&&preflight.coverage,'The split did not pass every required test exactly once.')
  const samples:{pair:number;mode:Mode;wallMs:number;processMs:number;tests:number;digest:string;
    suites:typeof warm.report.suites}[]=[]
  for(let pair=0;pair<pairs;pair++){
    const order:Mode[]=pair%2?['balanced','baseline']:['baseline','balanced']
    for(const mode of order){
      const r=yield* measure(engine,mode,expected,estimates,json)
      const stable=before.fingerprint===(yield* inspect()).fingerprint&&bundle===(yield* releaseDigest())
      yield* required(stable&&r.passed&&r.coverage&&proof===r.digest,
        'Comparison stopped for changed inputs, a failed check or different test coverage. No speed result.')
      samples.push({pair:pair+1,mode,wallMs:r.wallMs,processMs:r.processMs,tests:r.count,digest:r.digest,suites:r.report.suites})
      yield* Console.error('Pair '+(pair+1)+'/'+pairs+' · '+mode+' · '+r.wallMs+'ms · '+r.count+' browser cases')
    }
  }
  const summary=(mode:Mode)=>{
    const rows=samples.filter(r=>r.mode===mode)
    return {mode,medianWallMs:median(rows.map(r=>r.wallMs)),medianProcessMs:median(rows.map(r=>r.processMs))}
  }
  const baseline=summary('baseline'),balanced=summary('balanced')
  const result={version:1,...before,bundle,platform:process.platform,arch:process.arch,node:process.version,pairs,
    required:suites,inventory:expected.map(r=>r.id).sort(),coverage:proof,cache:'warm',estimates,lanes:schedule(engine,estimates),
    baseline,balanced,samples}
  if(json)return yield* Console.log(JSON.stringify(result))
  yield* Console.table([baseline,balanced])
  yield* Console.log('Matched '+pairs+' pairs, '+expected.length+' browser cases each. Process time sums command durations. It does not measure CPU or billing.')
})
