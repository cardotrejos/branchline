import {strict as assert} from 'node:assert'
import {test} from 'node:test'
import {readFileSync} from 'node:fs'
import * as Effect from 'effect/Effect'
import {createEngine} from '../shared/engine.ts'
import {browserProjects} from '../shared/model.ts'
import {casesDigest,sameCases,readCases,schedule,weights,listCases} from '../scripts/distribute.ts'
import {median} from '../scripts/benchmark.ts'
import {run} from './runtime.ts'

const engine=createEngine(new WebAssembly.Module(readFileSync('shared/engine.wasm')))
test('Blood assigns every preview group once and adjusts to measured durations',()=>run(Effect.sync(()=>{
  const result=schedule(engine,weights)
  assert.equal(result.length,3)
  assert.deepEqual(result.flat().sort(),[...browserProjects,'test:github','test:integration'].sort())
  assert.deepEqual(result,schedule(engine,weights))
  assert.notDeepEqual(result,schedule(engine,{...weights,'project-ci':60000}))
  assert.throws(()=>schedule(engine,{...weights,github:-1}))
  assert.equal(median([1,2,20,3,5]),3)
  assert.equal(median([1,8,4,2]),3)
})))

test('the comparison rejects missing, duplicate, skipped, retried or broken cases',()=>run(Effect.sync(()=>{
  const fixture=(retry=0,status='passed')=>readCases(JSON.stringify({suites:[{specs:[],suites:[{specs:[
    {id:'abc',tests:[{projectName:'pipeline',status:'expected',expectedStatus:'passed',results:[{status,duration:5,retry}]}]},
    {id:'other',tests:[{projectName:'dashboard',status:'expected',expectedStatus:'passed',results:[{status:'passed',duration:7,retry:0}]}]}
  ]}]}]}))
  const rows=fixture()
  assert.equal(casesDigest(rows),casesDigest(rows.slice().reverse()))
  assert.ok(sameCases(rows,rows.slice().reverse()))
  for(const actual of [rows.slice(1),[rows[0],rows[0]],fixture(1),fixture(0,'skipped'),fixture(0,'failed'),[],
    [...rows,rows[0]],[{...rows[0],id:'replaced'},rows[1]]])assert.ok(!sameCases(rows,actual))
  assert.ok(!sameCases([],[]))
})))

test('preview discovery includes the installed browser projects and rejects runner errors',()=>run(Effect.gen(function*(){
  const inventory=yield* listCases()
  assert.deepEqual(new Set(inventory.map(row=>row.project)),new Set(browserProjects))
  assert.ok(inventory.some(row=>row.project==='install'))
  assert.throws(()=>readCases(JSON.stringify({suites:[],errors:[{message:'worker exited'}]})))
})))
