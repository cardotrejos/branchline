import * as Effect from 'effect/Effect'
import {randomUUID} from 'node:crypto'
import {strict as assert} from 'node:assert'
import {githubProvider,repo,installation} from './github-provider.ts'
import {step,suite} from './runtime.ts'
import {localServer} from './local-server.ts'
import {githubConnection,appRegistration} from '../shared/connection.ts'
import type {Dashboard} from '../shared/model.ts'
import * as S from 'effect/Schema'

// Exercise the packaged Worker and the same SQL/alarms used in production.
// Timings include loopback HTTP and a local GitHub simulator. Treat them as
// measurements only. Correctness and isolation assertions are the gates.
suite(Effect.scoped(Effect.gen(function*(){
  const {state,calls,settings,deliver,privateFields}=yield* githubProvider()
  state.ids=Array.from({length:100},(_,i)=>i+1)
  const {request,login,origin}=yield* localServer(undefined,undefined,settings)
  const idle=()=>Effect.gen(function*(){
    for(;;){
      const r=yield* request('github?version=2')
      const status=yield* S.decodeUnknownEffect(githubConnection)(yield* step(()=>r.json()))
      assert.equal(status.error,null)
      assert.equal(status.parked,0)
      if(!status.pending&&status.phase==='connected')return status
      yield* Effect.sleep(100)
    }
  })
  yield* login()
  const setup=yield* request('github/register',{owner:'sample'})
  const form=yield* S.decodeUnknownEffect(appRegistration)(yield* step(()=>setup.json()))
  const cookie=setup.headers.get('set-cookie')!.split(';')[0]
  const result=yield* step(signal=>fetch(origin+'/github/callback?code=temporary-code&state='+form.state,{signal,headers:{Cookie:cookie},redirect:'manual'}))
  assert.equal(result.status,303)
  const workspace=()=>request('workspace').pipe(Effect.flatMap(r=>step(()=>r.json() as Promise<Dashboard>)))
  const start=Date.now()
  yield* deliver(origin,'installation',{installation,action:'created'})
  yield* idle()
  const took=Date.now()-start
  const previous=yield* workspace()
  const before={...calls}
  state.runAttempt=2
  state.success=true
  state.title='Updated'
  const events=Array.from({length:200},(_,i)=>({key:randomUUID(),id:1+i%20}))
  const samples:number[]=[]
  const init=Date.now()
  yield* Effect.forEach([...events,...events.slice(0,100)],({id,key})=>Effect.gen(function*(){
    const start=performance.now()
    const r=yield* deliver(origin,'workflow_job',{installation,repository:repo(id),workflow_job:{run_id:id+30,head_sha:'4'.repeat(40)}},key)
    assert.equal(r.status,202)
    const result=yield* step(()=>r.json() as Promise<{accepted:boolean}>)
    assert.ok(result.accepted)
    samples.push(performance.now()-start)
  }),{concurrency:12,discard:true})
  const received=Date.now()-init
  const done=yield* idle()
  const finished=Date.now()-init
  assert.equal(done.delivered,201)
  assert.equal(done.duplicates,100)
  const data=yield* workspace()
  privateFields(data)
  assert.equal(data.runs.length,100)
  assert.equal(data.pulls.length,100)
  assert.equal(data.issues.length,100)
  for(const p of data.pulls)assert.equal(p.checks,Number(p.projectId.slice(3))<=20?'passed':'failed')
  for(const x of data.runs)assert.equal(x.attempt,Number(x.projectId.slice(3))<=20?2:1)
  for(const section of ['issues','pulls','runs','deployments'] as const){
    const unchanged=(d:Dashboard)=>d[section].filter(r=>Number(r.projectId.slice(3))>20)
    assert.deepEqual(unchanged(data),unchanged(previous))
  }
  assert.equal(calls.runs,before.runs)
  assert.ok(calls.singles>=20&&calls.singles<=events.length)
  console.log({repos:100,setupMs:took,deliveries:samples.length,unique:done.delivered-1,duplicates:done.duplicates,pending:done.pending,
    webhooksElapsedMs:received,ackP95Ms:Math.round(samples.sort((a,b)=>a-b)[Math.ceil(samples.length*.95)-1]),settledMs:finished,
    providerBatchQueries:calls.graph-before.graph,singleRuns:calls.singles-before.singles,monthReads:calls.runs-before.runs})
})).pipe(Effect.timeout('130 seconds')))
