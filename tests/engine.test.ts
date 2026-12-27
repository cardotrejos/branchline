import * as Fiber from 'effect/Fiber'
import * as Deferred from 'effect/Deferred'
import {run} from './runtime.ts'
import * as Effect from 'effect/Effect'
import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {readFileSync} from 'node:fs'
import {createEngine, describe, executePlan} from '../shared/engine.ts'
import type {Pull} from '../shared/model.ts'

const compiled=new WebAssembly.Module(readFileSync('shared/engine.wasm'))
const engine=createEngine(compiled)
test('the Blood engine has no host capabilities',()=>{
  assert.deepEqual(WebAssembly.Module.imports(compiled),[])
  assert.equal(engine.plan('verify'),63)
  assert.equal(engine.plan('verify',8),13)
  assert.equal(engine.invalidate('verify',4),60)
  assert.equal(engine.invalidate('repository',4),44)
  assert.equal(engine.ready('repository',32,1,0),22)
  assert.equal(engine.ready('verify',32,1,0),6)
  assert.equal(describe(engine,'verify',8).map(job=>job.name).join(','),'Blood policy,Unit tests,Build dashboard')
})
test('all Blood subgraphs are closed over their dependencies and terminate',()=>{
  for(const kind of ['repository','verify','project'] as const){
    for(let target=0;target<64;target++){
      const required=engine.plan(kind,target)
      assert.equal(required&target,target)
      let done=0
      for(let i=0;i<6;i++){
        const next=engine.ready(kind,target,done,0)
        assert.equal(next&done,0)
        for(let step=0;step<6;step++){
          if(next&(1<<step))assert.equal(engine.dependencies(kind,step)&~done,0)
        }
        done|=next
      }
      assert.equal(done,required)
    }
  }
})
test('a failure blocks dependents while independent jobs finish, retry only repeats failed work and the gate',()=>run(Effect.gen(function*(){
  const order:number[]=[]
  const result=yield* executePlan(engine,'verify',step=>Effect.sync(()=>{
    order.push(step)
    if(step===1)throw new Error('private output')
    return {ok:true,detail:'passed'}
  }))
  assert.deepEqual(order,[0,1,2,3,4])
  assert.deepEqual(result.map(job=>job.state),['passed','failed','passed','passed','passed','skipped'])
  assert.doesNotMatch(JSON.stringify(result),/private output/)
  const retried:number[]=[]
  const jobs=yield* executePlan(engine,'verify',step=>Effect.sync(()=>{retried.push(step);return {ok:true,detail:'ok'}}),result)
  assert.deepEqual(retried,[1,5])
  assert.equal(jobs.filter(j=>j.reused).length,4)
  assert.ok(jobs.every(job=>job.state==='passed'))
  assert.ok(jobs.every(job=>job.reused?!job.timing:!!job.timing))
  assert.deepEqual(jobs[5].timing?.needs,['Type checks','Unit tests','Build dashboard','Worker preview'])
  for(const job of result)if(job.timing){
    assert.ok(job.timing.startMs>=job.timing.readyMs!)
    for(const name of job.timing.needs??[]){
      const prior=result.find(j=>j.name===name)!.timing!
      assert.ok(job.timing.readyMs!>=prior.startMs+prior.elapsedMs)
    }
  }
})))
test('independent work can run concurrently and a target does not run unrelated jobs',()=>run(Effect.gen(function*(){
  let active=0, peak=0
  const result=yield* executePlan(engine,'repository',()=>Effect.gen(function*(){
    active++
    peak=Math.max(peak,active)
    yield* Effect.yieldNow
    active--
    return {ok:true,detail:'ok'}
  }),[],2|4|16)
  assert.equal(result.length,4)
  assert.equal(peak,3)
})))
test('pass rate is rounded after aggregation, missing evidence stays unknown',()=>{
  assert.equal(engine.rate(0,0),null)
  assert.equal(engine.rate(1,2),33.33)
  assert.equal(engine.rate(100,0),100)
  assert.equal(engine.rate(0,4),0)
  assert.equal(engine.rate(20122,1221),94.28)
})
test('review results preserve conflicts, drafts and missing checks',()=>{
  const pulls:Pull[]=[]
  for(const draft of [true,false])for(const conflicted of [false,true])
    for(const review of ['approved','changes','requested','none'] as const)
      for(const checks of ['failed','passed','running','queued','skipped','canceled','unknown'] as const)
        pulls.push({id:'check-'+pulls.length,draft,conflicted,review,checks} as Pull)
  const {decisions,blocked}=engine.reviewsFor(pulls)
  for(const p of pulls){
    const label=p.draft?'Draft':p.conflicted?'Conflicts':p.review==='changes'?'Changes requested':
      p.checks==='failed'?'Checks failed':['queued','running'].includes(p.checks)?'Checks pending':
      p.review==='requested'?'Review required':p.checks!=='passed'?'No check result':p.review==='approved'?'Approved':'Checks passed'
    assert.equal(decisions[p.id],label)
    assert.equal(blocked.has(p.id),['Conflicts','Changes requested','Checks failed','Review required'].includes(label))
  }
})
test('tree policy never passes a partial tree and distinguishes each finding',()=>{
  assert.equal(engine.treePolicy(0,0),1)
  assert.equal(engine.treePolicy(1,3),2)
  assert.equal(engine.treePolicy(2,5),3)
  assert.equal(engine.treePolicy(3,9),4)
  assert.equal(engine.treePolicy(4,1),5)
  assert.equal(engine.treePolicy(3,25),0)
})

test('interrupting a run releases its jobs and never schedules a dependent', {timeout:3000},()=>run(Effect.gen(function*(){
  const ready=yield* Deferred.make<void>()
  const started:number[]=[]
  let released=false
  const task=executePlan(engine,'verify',index=>Effect.gen(function*(){
    started.push(index)
    yield* Deferred.succeed(ready,undefined)
    return yield* Effect.never
  }).pipe(Effect.ensuring(Effect.sync(()=>{released=true}))))
  const fiber=yield* Effect.forkChild(task)
  yield* Deferred.await(ready)
  yield* Fiber.interrupt(fiber)
  assert.ok(released)
  assert.deepEqual(started,[0])
})))

test('release and restoration authority stop at each missing fact and never replay a write',()=>{
  for(let mask=0;mask<128;mask++){
    const facts={eligible:!!(mask&1),current:!!(mask&2),fresh:!!(mask&4),sealed:!!(mask&8),
      approved:!!(mask&16),waiting:!!(mask&32),reserved:!!(mask&64)}
    assert.equal(engine.approval('seal',facts),mask===15)
    assert.equal(engine.approval('restore',facts),mask===15)
    assert.equal(engine.approval('decide',facts),mask===47)
    assert.equal(engine.approval('reserve',facts),mask===31)
  }
  for(let n=0;n<32;n++){
    assert.equal(engine.manifestReuse(true,true,false,n,0),n<3?'shadow':'reuse')
    assert.equal(engine.manifestReuse(true,true,false,n,7),'shadow')
    assert.equal(engine.manifestReuse(false,true,false,n,0),'run')
    assert.equal(engine.manifestReuse(true,true,true,n,0),'run')
    assert.equal(engine.manifestReuse(true,false,false,n,0),'run')
  }
})

test('only a trusted change to the same ref or a new default head can supersede a build before reservation',()=>{
  for(let mask=0;mask<64;mask++){
    const facts={trusted:!!(mask&1),changed:!!(mask&2),sameRef:!!(mask&4),
      incomingDefault:!!(mask&8),checksOnly:!!(mask&16),reserved:!!(mask&32)}
    assert.equal(engine.projectSupersedes(facts),facts.trusted&&facts.changed&&!facts.reserved&&
      (facts.sameRef||facts.incomingDefault&&facts.checksOnly))
  }
})

test('a daily cap only admits work when its entire lease fits',()=>{
  for(const limit of [960,1800,86400]){
    for(const used of [0,1,limit-961,limit-960,limit-959,limit,limit+1].filter(v=>v>=0)){
      assert.equal(engine.capacity(limit,used,960),used+960<=limit?'reserve':'hold')
      assert.equal(engine.capacity(limit,used,960,true),'read')
    }
  }
  assert.equal(engine.capacity(0,86400,960),'reserve')
  for(const used of [-1,0.5,NaN,2**32])assert.equal(engine.capacity(3600,used,960),'hold')
})
