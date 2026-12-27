import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {readFileSync} from 'node:fs'
import * as S from 'effect/Schema'
import {createEngine} from '../shared/engine.ts'
import {checkGithub,decodeSnapshot,emptySnapshot,strict,type Project,type Run} from '../shared/model.ts'
import {identity,limitedUntil,planReads} from '../scripts/coverage.ts'
import {prepareSnapshot} from '../scripts/transfer.ts'
import {manifest,maxChunk,stage} from '../shared/transfer.ts'
import {groupParts,retained,decodeSegments,type Verified} from '../worker/segments.ts'

const engine=createEngine(new WebAssembly.Module(readFileSync('shared/engine.wasm')))
const at='2026-12-25T00:10:00.000Z'
const last='2026-12-25T00:00:00.000Z'
const since='2026-11-24T00:00:00.000Z'
const projects:Project[]=Array.from({length:16},(_,i)=>({
  id:'gh-'+(100+i),name:'quiet-'+i,source:'github',owner:'demo',updatedAt:since,language:null,branch:'main',
  archived:false,fork:false,private:true,head:'1'.repeat(40)
}))
const run:Run={projectId:projects[7].id,id:'run-7',number:1,attempt:1,event:'push',state:'failed',name:'Test',
  title:'Run',duration:5,branch:'main',source:'github',sha:'1'.repeat(40),startedAt:since,updatedAt:since}
const saved={...emptySnapshot('demo'),since,syncedAt:last,projects,runs:[run]}
const cache={version:1 as const,snapshot:identity(saved),windows:projects.map(p=>({project:p.id,through:last,full:last}))}

test('the Blood refresh policy covers all 256 fact combinations',()=>{
  for(let i=0;i<256;i++){
    const flag=(bit:number)=>!!(i&bit)
    const result=engine.coverage({owned:flag(1),known:flag(2),fresh:flag(4),changed:flag(8),
      active:flag(16),rotate:flag(32),incomplete:flag(64),force:flag(128)})
    const expected=!flag(1)?'remove':!flag(2)||!flag(4)||flag(32|64|128)?'full':flag(8|16)?'recent':'defer'
    assert.equal(result,expected)
  }
})

test('only proven quiet repositories are deferred, with oldest-first rotation and time expiry',()=>{
  const current=[...projects]
  current[4]={...projects[4],head:'2'.repeat(40)}
  current[8]={...projects[8],owner:'other'}
  const active=new Set([projects[5].id])
  const plan=planReads(engine,saved,cache,since,at,false).complete(current,active)
  assert.deepEqual(plan.slice(0,9).map(r=>r.action),['full','full','defer','defer','recent','recent','defer','full','remove'])
  assert.equal(plan[7].from,since)
  const rotated={...cache,windows:cache.windows.map((w,i)=>i<2?{...w,through:at,full:at}:w)}
  assert.deepEqual(planReads(engine,saved,rotated,since,at,false).complete(projects,active).slice(0,4).map(r=>r.action),
    ['defer','defer','full','full'])
  const all=(time:string,force:boolean,stamp=cache)=>planReads(engine,saved,stamp,since,time,force).complete(projects,active).every(p=>p.action==='full')
  assert.ok(all(at,true))
  assert.ok(all('2026-12-25T01:00:00Z',false))
  assert.ok(all(at,false,{...cache,snapshot:'old-file'}))
  assert.ok(all(at,false,{...cache,windows:[]}))
})

test('every read started from one page remains required after revocations and oldest-first rotation',()=>{
  const extra={...projects[0],id:'gh-44',name:'added'}
  const index=planReads(engine,saved,cache,since,at,false)
  for(let mask=0;mask<1024;mask++){
    const current=projects.filter((_,i)=>i>=10||mask&(1<<i))
    if(mask%2)current.push(extra)
    const open=new Set(current.filter((_,i)=>i%3===1).map(p=>p.id))
    const all=index.complete(current,open)
    for(const early of index.early(current.slice().reverse(),current.length)){
      const final=all.find(p=>p.project.id===early.project.id)
      assert.equal(final?.action,'full')
      assert.equal(final.from,early.from)
    }
    assert.equal(index.early([{...extra,owner:'other'}],current.length).length,0)
  }
})

test('GitHub backpressure stops the sweep and respects the longer reset time',()=>{
  assert.equal(limitedUntil('Retry-After: 80','HTTP 429',2000),82000)
  assert.equal(limitedUntil('X-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 300\r\nRetry-After: 1','HTTP 403',2000),300000)
  assert.equal(limitedUntil('','secondary rate limit',1000),61000)
  assert.equal(limitedUntil('','HTTP 404',1000),null)
})

test('canonical, Unicode-safe sections stay within the wire limit and reuse old history',()=>{
  const data={...saved,runs:Array.from({length:1700},(_,i)=>({...run,id:'run-'+i,title:'𐐀'.repeat(150)}))}
  const {parts,chunks}=prepareSnapshot(data)
  assert.ok(parts.length>7)
  assert.ok(chunks.every(chunk=>chunk.length<=maxChunk))
  assert.deepEqual(JSON.parse(chunks.join('')),data)
  S.decodeUnknownSync(manifest,strict)({generation:1,parts})
  for(const [index,content] of chunks.entries())S.decodeUnknownSync(stage,strict)({generation:1,parts:[{index,content}]})
  const changed=prepareSnapshot({...data,syncedAt:at})
  assert.deepEqual(changed.parts.slice(1),parts.slice(1))
  assert.notEqual(changed.parts[0].sha256,parts[0].sha256)
})

function decodePlan(input:typeof saved,before?:Verified){
  const data=checkGithub(decodeSnapshot(input))
  const {parts,chunks}=prepareSnapshot(data)
  const layout=groupParts(parts)
  const keep=retained(layout,parts,before)
  const result=decodeSegments(layout,parts,chunks.map((text,i)=>keep.has(i)?undefined:text),before)
  assert.deepEqual(checkGithub(result.data),data)
  return result
}
test('verified sections share immutable records across retries, moves and very large job trees',()=>{
  const big={...run,jobs:Array.from({length:4},(_,i)=>({
    name:'Job '+i,duration:1,state:'passed' as const,steps:Array.from({length:190},()=>({
      name:'枝𐐀'.repeat(150),duration:1,state:'passed' as const
    }))
  }))}
  const runs=[big,...Array.from({length:940},(_,i)=>({...run,id:'run-new-'+i,title:'a'.repeat(150)}))]
  const before=decodePlan({...saved,runs})
  assert.ok(before.parts.filter(p=>p.more).length>=2)
  const after=decodePlan({...saved,syncedAt:at,runs,notices:['Last check']},before)
  assert.equal(before.data.runs,after.data.runs)
  assert.notEqual(before.data.notices,after.data.notices)
  const updated=decodePlan({...saved,syncedAt:at,runs:[{...big,title:'Altered'},...runs.slice(1)]},after)
  assert.notEqual(updated.data.runs[0],after.data.runs[0])
  assert.equal(updated.data.runs.at(-1),after.data.runs.at(-1))
  const moved=decodePlan({...saved,runs,projects:[...projects,...Array.from({length:650},(_,i)=>({
    ...projects[0],name:'large-directory-'+i,id:'gh-'+(5000+i)
  }))]},before)
  assert.equal(moved.data.runs,before.data.runs)
  assert.notEqual(moved.data.projects,before.data.projects)
})
test('a different field, invalid boundary, excess key or total over the collection limit cannot reuse verified records',()=>{
  const previous=decodePlan(saved)
  const {parts,chunks}=prepareSnapshot(previous.data)
  assert.throws(()=>groupParts(parts.slice(1)))
  assert.throws(()=>groupParts(parts.map((p,i)=>i===1?{...p,more:true}:p)))
  assert.throws(()=>groupParts(parts.map((p,i)=>i===6?{...p,field:'pulls'}:p)))
  for(const value of [chunks[1].slice(1),chunks[1]+' ',chunks[1].replace('{"id":','{"extra":true,"id":')]){
    const forged=chunks.map((x,i)=>i===1?value:x)
    assert.throws(()=>decodeSegments(groupParts(parts),parts,forged))
  }
  const over=prepareSnapshot({...previous.data,notices:Array.from({length:3001},(_,i)=>'notice-'+i+'x'.repeat(60))})
  assert.ok(over.parts.filter(p=>p.field==='notices').length>1)
  assert.throws(()=>decodeSegments(groupParts(over.parts),over.parts,over.chunks,previous))
})
