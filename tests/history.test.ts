import {strict as assert} from 'node:assert'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import {createEngine} from '../shared/engine.ts'
import {emptySnapshot,type Project} from '../shared/model.ts'
import {planReads,RateLimit} from '../scripts/coverage.ts'
import {inventory} from './batch-inventory.ts'
import {matchesInventory} from '../shared/ingest.ts'
import {InventoryChanged,readHistories} from '../scripts/history.ts'
import {rejects,run} from './runtime.ts'

const engine=createEngine(new WebAssembly.Module(readFileSync('shared/engine.wasm')))
const at='2026-12-25T10:00:00.000Z'
const since='2026-11-24T00:00:00Z'
const planner=planReads(engine,null,null,since,at,false)
const repo=(id:number,login='demo')=>({
  name:'project-'+id,databaseId:id,owner:{login},isPrivate:true,isFork:false,isArchived:false,
  pushedAt:null,updatedAt:since,primaryLanguage:null,defaultBranchRef:null,
  pullRequests:{totalCount:0,nodes:[]},issues:{totalCount:0,nodes:[]},deployments:{totalCount:0,nodes:[]}
})
const page=(ids:number[],count:number,next='',login='demo',owner=login)=>({data:{viewer:{login,
  repositories:{totalCount:count,nodes:ids.map(id=>repo(id,owner)),pageInfo:{endCursor:next,hasNextPage:!!next}}
}}})
const full=(projects:Project[])=>({...emptySnapshot('demo'),projects,pages:1})

test('history stays bound to the inventoried identity after redirects and name reuse',()=>run(Effect.gen(function*(){
  const project:Project={id:'gh-101',name:'project-101',owner:'demo',branch:'main',source:'github',
    private:true,archived:false,fork:false,language:null,head:null,updatedAt:since}
  const expected={id:101,name:project.name,owner:{login:'demo'}}
  assert.ok(matchesInventory(project,expected))
  for(const other of [undefined,{...expected,id:102},{...expected,owner:{login:'other'}},{...expected,name:'old-name'}])
    assert.ok(!matchesInventory(project,other))
  yield* rejects(readHistories(planner,at,visit=>inventory('demo',visit,()=>Effect.succeed(page([101],1))),
    ()=>Effect.fail(new InventoryChanged())),/identity changed/)
})))

test('owned workflow reads overlap pagination and retain a bounded shared pool', {timeout:5000},()=>run(Effect.gen(function*(){
  const busy=yield* Deferred.make<void>()
  const paged=yield* Deferred.make<void>()
  const ids=new Set<string>()
  let active=0,peak=0,searching=true
  const result=yield* readHistories(planner,at,visit=>inventory('demo',visit,after=>Effect.gen(function*(){
    if(!after)return page([1,2,3,4],8,'next')
    yield* Deferred.await(busy)
    assert.equal(active,3)
    searching=false
    yield* Deferred.succeed(paged,undefined)
    return page([5,6,7,8],8)
  })),(p,from)=>Effect.gen(function*(){
    assert.equal(from,since)
    assert.ok(!ids.has(p.id))
    ids.add(p.id)
    active++
    peak=Math.max(peak,active+Number(searching))
    if(active===3)yield* Deferred.succeed(busy,undefined)
    yield* Deferred.await(paged)
    yield* Effect.sleep(3)
    active--
    return []
  })).pipe(Effect.timeout(3000))
  assert.equal(peak,4)
  assert.equal(active,0)
  assert.equal(result.results.size,8)
  assert.equal(result.data.pages,2)
  assert.deepEqual(result.reads.map(r=>r.project.id),Array.from({length:8},(_,i)=>'gh-'+(i+1)))
})))

test('a changed account, transferred project or inconsistent inventory cancels in-flight work', {timeout:5000},()=>run(Effect.gen(function*(){
  for(const [second,reason] of [
    [page([2],2,'','other'),/another owner/],
    [page([2],2,'','demo','other'),/Only repositories/],
    [page([1],2),/duplicate project/],
    [page([2],3),/count changed/],
    [page([2],2,'next'),/cursor/],
    [page([],2),/count changed/]
  ] as const){
    const begun=yield* Deferred.make<void>()
    let clean=false
    const task=readHistories(planner,at,visit=>inventory('demo',visit,after=>Effect.gen(function*(){
      if(!after)return page([1],2,'next')
      yield* Deferred.await(begun)
      return second
    })),p=>Effect.gen(function*(){
      assert.equal(p.id,'gh-1')
      yield* Deferred.succeed(begun,undefined)
      return yield* Effect.never
    }).pipe(Effect.ensuring(Effect.sync(()=>{clean=true}))))
    yield* rejects(task.pipe(Effect.timeout(2000)),reason)
    assert.ok(clean)
  }
})))

test('a rate limit interrupts both a blocked producer and outstanding workflow requests', {timeout:4000},()=>run(Effect.gen(function*(){
  const projects:Project[]=Array.from({length:90},(_,i)=>({id:'gh-'+i,owner:'demo',name:'test-'+i,
    branch:'main',source:'github',private:true,archived:false,fork:false,language:null,head:null,updatedAt:since}))
  const ready=yield* Deferred.make<void>()
  let started=0,closed=0,finished=false
  const task=readHistories(planner,at,visit=>Effect.gen(function*(){
    yield* visit(projects,projects.length)
    finished=true
    return full(projects)
  }),()=>Effect.gen(function*(){
    const n=++started
    if(n===3)yield* Deferred.succeed(ready,undefined)
    if(n!==1)return yield* Effect.never
    yield* Deferred.await(ready)
    return yield* Effect.fail(new RateLimit(100000))
  }).pipe(Effect.ensuring(Effect.sync(()=>{closed++}))))
  yield* rejects(task.pipe(Effect.timeout(2000)),/GitHub paused requests/)
  assert.equal(finished,false)
  assert.equal(started,3)
  assert.equal(closed,3)
})))
