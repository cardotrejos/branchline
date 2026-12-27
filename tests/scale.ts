import {strict as assert} from 'node:assert'
import {gzipSync} from 'node:zlib'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {checkArchive,checkGithub,decodeSnapshot,strict,type Snapshot} from '../shared/model.ts'
import {catalogSchema} from '../shared/catalog.ts'
import {overviewSchema} from '../shared/overview.ts'
import {localServer} from './local-server.ts'
import {rejects,step,suite} from './runtime.ts'

function generated(count:number,runs:number,stamp:number):Snapshot{
  const at=(seconds:number)=>new Date(stamp-seconds*1000).toISOString()
  const sha=(i:number)=>i.toString(16).padStart(40,'0')
  const projects=Array.from({length:count},(_,i)=>({
    id:'gh-'+(10000+i),name:'service-'+i,owner:'sample',source:'github',branch:'main',head:sha(i),
    language:'Blood',private:true,fork:false,archived:i%91===0,updatedAt:at(i)
  }))
  const rows=Array.from({length:runs},(_,i)=>({
    id:'run-'+(100000+i),number:i+1,projectId:projects[i%count].id,sha:sha(i),name:'Build and test',title:'Check '+i,
    source:'github',event:'push',branch:'main',startedAt:at(i*90+40),updatedAt:at(i*90),attempt:1,
    duration:40,state:i%13===0?'failed':i%19===0?'queued':'passed'
  }))
  return checkGithub(decodeSnapshot({version:1,owner:'sample',projects,runs:rows,notices:[],issues:[],pulls:[],deployments:[],
    since:at(31*86400),syncedAt:at(0)}))
}

suite(Effect.scoped(Effect.gen(function*(){
  const directory=yield* Effect.acquireRelease(step(()=>mkdtemp(join(tmpdir(),'branchline-restart-'))),
    path=>step(()=>rm(path,{recursive:true,force:true,maxRetries:3})).pipe(Effect.orDie))
  const getServer=()=>localServer(directory,join(directory,'state'))
  const yesterday=generated(103,1240,Date.now()-86_460_000)
  const first={...yesterday,syncedAt:new Date(Date.now()-60_000).toISOString()}
  const second=generated(2000,25000,Date.now()-1000)
  const pending=yield* Effect.scoped(Effect.gen(function*(){
    const server=yield* getServer()
    // Import owner adapters only after localServer has set its disposable home.
    const {begin,transfer,prepareSnapshot}=yield* step(()=>import('../scripts/transfer.ts'))
    const start=yield* begin(server.origin)
    yield* transfer(server.origin,start.generation,yesterday)
    yield* server.login()
    const currentDay=Effect.gen(function*(){
      const response=yield* server.request('overview')
      const dto=S.decodeUnknownSync(overviewSchema,strict)(yield* step(()=>response.json()))
      return dto.activity.buckets.at(-1)?.date
    })
    assert.equal(yield* currentDay,yesterday.syncedAt.slice(0,10))
    const dayChange=yield* transfer(server.origin,(yield* begin(server.origin)).generation,first)
    assert.equal(dayChange.changed,1)
    assert.equal(yield* currentDay,first.syncedAt.slice(0,10))
    const {generation}=yield* begin(server.origin)
    const {parts,chunks}=prepareSnapshot(second)
    const {missing}=yield* server.admin<{missing:number[]}>(server.origin,'/admin/refresh/plan',{generation,parts})
    const index=missing[0]
    yield* server.admin(server.origin,'/admin/refresh/stage',{generation,parts:[{index,content:chunks[index]}]})
    yield* rejects(server.admin(server.origin,'/admin/refresh/publish',{generation}),/409/)
    return {generation,missing:missing.length}
  }))
  const active=yield* Effect.scoped(Effect.gen(function*(){
    const {origin,admin,login,request}=yield* getServer()
    const {transfer}=yield* step(()=>import('../scripts/transfer.ts'))
    const prior=checkArchive(yield* admin(origin,'/admin/export'))
    assert.deepEqual(prior.imported,first)
    yield* login()
    const overview=yield* request('overview')
    const raw=yield* step(()=>overview.text())
    assert.ok(gzipSync(raw).length<32*1024)
    const publishing=transfer(origin,pending.generation,second)
    const snapshots=yield* Effect.all([publishing,Effect.forEach(Array.from({length:24}),()=>Effect.gen(function*(){
      const response=yield* request('overview')
      const page=S.decodeUnknownSync(overviewSchema,strict)(yield* step(()=>response.json()))
      const pairs=[[first.projects.length,first.syncedAt],[second.projects.length,second.syncedAt]]
      assert.ok(pairs.some(([count,stamp])=>count===page.options.length&&stamp===page.lastImport))
    }),{concurrency:4})],{concurrency:2})
    assert.equal(snapshots[0].changed,pending.missing-1)
    return snapshots[0]
  }))
  const {origin,admin,login,request}=yield* getServer()
  const {begin,transfer}=yield* step(()=>import('../scripts/transfer.ts'))
  yield* rejects(admin(origin,'/admin/refresh/fail',{generation:pending.generation}),/409/)
  const receipt=yield* admin(origin,'/admin/refresh/publish',{generation:pending.generation})
  assert.equal(receipt.syncedAt,second.syncedAt)
  const archive=checkArchive(yield* admin(origin,'/admin/export'))
  assert.deepEqual(archive.imported,second)
  yield* login()
  const sizes:Record<string,number>={}
  for(const name of ['overview','catalog?page=runs','catalog?page=projects']){
    const response=yield* request(name)
    const raw=yield* step(()=>response.text())
    sizes[name]=gzipSync(raw).length
    assert.ok(sizes[name]<32*1024)
    if(name==='overview'){
      const dto=S.decodeUnknownSync(overviewSchema,strict)(JSON.parse(raw))
      assert.equal(dto.options.length,2000)
      assert.equal(dto.rows.length,7)
    }else{
      const dto=S.decodeUnknownSync(catalogSchema,strict)(JSON.parse(raw))
      assert.equal(dto.listing?.rows.length,25)
    }
  }
  const next=yield* begin(origin)
  const delta=yield* transfer(origin,next.generation,{...second,syncedAt:new Date().toISOString()})
  assert.equal(delta.changed,1)
  assert.ok(delta.sent<256)
  const warm=checkArchive(yield* admin(origin,'/admin/export')).imported!
  const queued=yield* request('overview')
  const failed=S.decodeUnknownSync(overviewSchema,strict)(yield* step(()=>queued.json())).rows[0]
  assert.equal(failed.ref.type,'run')
  const change:Snapshot={...warm,syncedAt:new Date(Date.parse(warm.syncedAt)+10).toISOString(),
    runs:warm.runs.map(r=>r.id===failed.ref.id?{...r,state:'passed',title:'Replaced'}:r)}
  const modified=yield* transfer(origin,(yield* begin(origin)).generation,change)
  assert.ok(modified.sent<modified.total/10)
  assert.deepEqual(checkArchive(yield* admin(origin,'/admin/export')).imported,change)
  const page=yield* request('overview')
  const result=S.decodeUnknownSync(overviewSchema,strict)(yield* step(()=>page.json()))
  assert.equal(result.lastImport,change.syncedAt)
  assert.ok(!result.rows.some(row=>row.ref.id===failed.ref.id))
  const fresh=yield* localServer(directory)
  yield* admin(fresh.origin,'/admin/restore',archive)
  const restored=checkArchive(yield* admin(fresh.origin,'/admin/export'))
  assert.deepEqual({...restored,savedAt:archive.savedAt},archive)
  console.log('Two restarts, incomplete publication, resume, duplicate receipt and clean restore passed.',
    {projects:second.projects.length,runs:second.runs.length,gzipBytes:sizes,snapshotBytes:active.total,metadataOnlyBytes:delta.sent,changedRunBytes:modified.sent})
})))
