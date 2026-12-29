import {strict as assert} from 'node:assert'
import {test} from 'node:test'
import {readFileSync} from 'node:fs'
import * as Effect from 'effect/Effect'
import config from '../e2e.config.ts'
import {createEngine} from '../shared/engine.ts'
import {browserProjects} from '../shared/model.ts'
import {withBrowserWorkers,casesDigest,sameCases,readCases,schedule,weights,listCases,previewMode} from '../scripts/distribute.ts'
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
  const fixture=(retry=0,status='passed',cleanup='complete')=>readCases(JSON.stringify({
    schemaVersion:'report-1',run:{status:'passed',exitCode:0,results:[
      {id:'abc',targetId:'pipeline',selected:true,status,attempts:[{status,durationMs:5,index:retry,cleanup}]},
      {id:'other',targetId:'dashboard',selected:true,status:'passed',attempts:[{status:'passed',durationMs:7,index:0,cleanup:'complete'}]}
    ]}}))
  const rows=fixture()
  assert.equal(casesDigest(rows),casesDigest(rows.slice().reverse()))
  assert.ok(sameCases(rows,rows.slice().reverse()))
  for(const actual of [rows.slice(1),[rows[0],rows[0]],fixture(1),fixture(0,'skipped'),fixture(0,'failed'),fixture(0,'passed','failed'),[],
    [...rows,rows[0]],[{...rows[0],id:'replaced'},rows[1]]])assert.ok(!sameCases(rows,actual))
  assert.ok(!sameCases([],[]))
})))

test('preview discovery includes the installed browser projects and rejects runner errors',()=>run(Effect.gen(function*(){
  const inventory=yield* listCases()
  assert.deepEqual(new Set(inventory.map(row=>row.project)),new Set(browserProjects))
  assert.ok(inventory.some(row=>row.project==='install'))
  assert.throws(()=>readCases(JSON.stringify({suites:[],errors:[{message:'worker exited'}]})))
})))

test('only independent projects share the extra browser worker',()=>run(Effect.sync(()=>{
  const lanes=schedule(engine,weights)
  const plan=withBrowserWorkers(lanes)
  assert.deepEqual(plan.map(p=>p.lane),lanes)
  assert.equal(plan.reduce((total,p)=>total+p.workers,0),4)
  assert.ok(plan.find(p=>p.workers===2)!.lane.every(name=>!name.startsWith('test:')))
  const budgets=(...groups:Parameters<typeof withBrowserWorkers>[0])=>withBrowserWorkers(groups).map(p=>p.workers)
  assert.deepEqual(budgets(['test:github','dashboard','github'],['pipeline'],[]),[1,1,1])
  assert.deepEqual(budgets(['project-ci','sign-in'],['dashboard','github'],['test:integration','test:github']),[2,1,1])
  assert.equal(config.workers,1)
  assert.deepEqual(config.targets?.map(p=>p.name).sort(),[...browserProjects].sort())
  assert.ok(config.targets?.every(p=>p.fullyParallel===false))
})))

test('normal previews use the calibrated plan and keep a one-worker control',()=>run(Effect.sync(()=>{
  assert.equal(previewMode([]),'balanced')
  assert.equal(previewMode(['--balanced']),previewMode([]))
  assert.equal(previewMode(['--baseline']),'baseline')
  const commands=withBrowserWorkers(schedule(engine,weights))
  assert.deepEqual(commands.find(c=>c.lane.includes('test:integration'))?.lane,['test:integration'])
})))
