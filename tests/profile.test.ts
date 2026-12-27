import {strict as assert} from 'node:assert'
import {test} from 'node:test'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {strict,suites,type Run,type PreviewReport} from '../shared/model.ts'
import {readPreview,queuedJobs} from '../shared/pipeline.ts'
import {compareProfiles,budgetFor,profileOf,profileSchema,reproduce,traceFor} from '../shared/profile.ts'
import {resolveProfile} from '../scripts/profile.ts'
import {run,rejects} from './runtime.ts'

// Millisecond offsets from three real self-hosted releases. No production
// identifiers, logs, views, or repository contents in the fixture.
const attempts=[
  [193288,41308,7793,1885,6740,8746,19412,28282,25004,53416,41584,53415,13769,67312,11197,78657,92036,170800,4197,179270,12329,192753,535],
  [218038,48395,7830,1309,3811,5287,22997,28454,37990,66620,48757,66619,15490,82283,8877,91348,95807,187303,3303,194991,20762,217229,809],
  [136647,23576,7275,616,2527,3254,11307,14658,19741,34490,23777,34492,10756,45345,3963,49410,59864,109360,961,113953,19699,136294,353]
]
const epoch=Date.parse('2026-12-01T10:10:00Z')
const at=(ms:number)=>new Date(epoch+ms).toISOString()
function fixture(n=2):Run{
  const [wall,,, ...times]=attempts[n]
  const jobs=queuedJobs()
  const graph=[null,null,[],[2],[2],[4],[5],[3,4,5,6],null,null]
  return {id:'run-'+n,number:n+7,attempt:1,sha:'b'.repeat(40),name:'Build',title:'private-title',
    event:'push',branch:'private-branch',projectId:'local-branchline',source:'artifacts',runner:'cloudflare',
    state:'passed',duration:Math.ceil(wall/1000),startedAt:at(0),updatedAt:at(wall),
    jobs:jobs.map((j,i)=>({...j,state:'passed',detail:'private-log',
      timing:{startMs:times[2*i],elapsedMs:times[2*i+1],needs:graph[i]?.map(k=>jobs[k].name)}}))}
}
const report:PreviewReport={version:1,epoch,suites:suites.map((name,i)=>({name,state:'passed',
  readyMs:0,startMs:i===2?800:0,elapsedMs:[800,3000,1600][i]}))}

test('replay the production clock, distinguish measured coverage, overlap and gaps',()=>{
  for(const [i,[wall,parallel,gap]] of attempts.entries()){
    const p=profileOf(fixture(i))
    assert.deepEqual(S.decodeUnknownSync(profileSchema,strict)(p),p)
    assert.deepEqual([p.wallMs,p.overlapMs,p.unassignedMs,p.coveredMs,p.longest,p.queueMs],[wall,parallel,gap,wall-gap,'preview',null])
    assert.deepEqual(p.criticalPath,['blood','unit','build','preview','gate'])
    assert.doesNotMatch(JSON.stringify(p),/private-/)
  }
})
test('bounded suite markers never turn log text into a result or duplicate a check',()=>{
  const parse=(v:unknown)=>readPreview('arbitrary output\nBRANCHLINE_PREVIEW_V1='+JSON.stringify(v)+'\n')
  assert.deepEqual(parse(report),report)
  for(const bad of [{...report,token:'unwanted'},{...report,version:2},{...report,suites:report.suites.slice(1)},
    {...report,suites:[report.suites[0],report.suites[0],report.suites[2]]},
    {...report,suites:report.suites.map(x=>({...x,readyMs:9000}))}])assert.equal(parse(bad),undefined)
  const r=fixture()
  r.jobs![6]={...r.jobs![6],preview:{offsetMs:300,suites:report.suites}}
  const p=profileOf(r)
  assert.equal(p.coveredMs,129372)
  assert.equal(p.spans.find(s=>s.id==='preview.github')?.waitMs,800)
  const trace=traceFor(p)!.resourceSpans[0].scopeSpans[0].spans
  assert.equal(trace.length,14)
  const preview=trace.find(s=>s.name==='Worker preview')!
  assert.match(preview.traceId,/^[a-f0-9]{32}$/)
  assert.equal(trace.filter(s=>'parentSpanId' in s&&s.parentSpanId===preview.spanId).length,3)
  assert.doesNotMatch(JSON.stringify(trace),/private-/)
  const misplaced=profileOf({...r,jobs:r.jobs!.map(j=>j.preview?{...j,preview:{...j.preview,offsetMs:null}}:j)})
  assert.equal(misplaced.spans.find(s=>s.id==='preview.github')?.startMs,null)
  assert.equal(traceFor(misplaced)!.resourceSpans[0].scopeSpans[0].spans.length,11)
})
test('incomplete, canceled, reused, or mismatched steps never become a spurious speedup',()=>{
  const r=fixture()
  const first=profileOf(r)
  r.jobs![3]={...r.jobs![3],state:'failed',timing:undefined}
  r.jobs![6]={...r.jobs![6],reused:true,producer:'run-0'}
  const next=profileOf({...r,queuedAt:at(-500),state:'failed'})
  assert.equal(next.queueMs,500)
  assert.equal(next.firstFailure,'types')
  assert.equal(next.spans[6].producer,'run-0')
  const change=compareProfiles(first,next)
  assert.equal(change.steps[6].change,'reused')
  assert.equal(change.steps[6].deltaMs,null)
  assert.equal(change.steps[3].deltaMs,null)
  const empty=profileOf({...r,jobs:[],state:'running',duration:null})
  assert.equal(empty.wallMs,null)
  assert.equal(empty.coveredMs,null)
  assert.equal(traceFor(empty),null)
  assert.equal(budgetFor([first,next,empty],'preview',90000).result,'unknown')
  const rows=attempts.map((_,i)=>profileOf(fixture(i)))
  assert.deepEqual(budgetFor(rows,'preview',92035),{key:'preview',count:3,medianMs:92036,limitMs:92035,result:'over'})
})
test('an ambiguous revision cannot resolve to the wrong attempt',()=>run(Effect.gen(function*(){
  const rows=attempts.map((_,i)=>profileOf(fixture(i)))
  yield* rejects(resolveProfile(rows,'bbbbbbb'),/Several attempts/)
  yield* rejects(resolveProfile(rows,'#9.2'),/No retained/)
  for(const ref of ['#9.1',rows[2].link,'run-2'])assert.equal((yield* resolveProfile(rows,ref)).number,9)
})))

test('shards are nested under the browser span and cannot inflate job time',()=>{
  const shards=[{projects:['dashboard','github'],tests:11,state:'passed',readyMs:0,startMs:0,elapsedMs:1700},
    {projects:['pipeline','project-ci','sign-in','install'],tests:7,state:'failed',readyMs:0,startMs:100,elapsedMs:2900}]
  const parse=(items:typeof shards)=>readPreview('BRANCHLINE_PREVIEW_V1='+JSON.stringify({...report,
    suites:report.suites.map(s=>s.name==='test:e2e'?{...s,state:'failed',shards:items}:s)}))
  assert.equal(parse([shards[0],{...shards[1],projects:shards[1].projects.slice(0,-1)}]),undefined)
  assert.equal(parse([shards[0],shards[0]]),undefined)
  assert.equal(parse([{...shards[0],elapsedMs:3001},shards[1]]),undefined)
  const r={...fixture(),state:'failed' as const}
  r.jobs![6]={...r.jobs![6],state:'failed',preview:{offsetMs:300,suites:parse(shards)!.suites}}
  const p=profileOf(r)
  assert.equal(p.firstFailure,'preview.e2e.2')
  assert.equal(p.coveredMs,129372)
  const trace=traceFor(p)!.resourceSpans[0].scopeSpans[0].spans
  const parent=trace.find(s=>s.name==='Browser tests')
  assert.equal(trace.filter(s=>'parentSpanId' in s&&s.parentSpanId===parent?.spanId).length,2)
})

test('an exact preview failure gives a safe local command while the raw assertion stays private',()=>{
  const run={...fixture(),state:'failed' as const}
  run.jobs![6]={...run.jobs![6],state:'failed',detail:'[dashboard] › tests/browser.spec.ts:123:1 › private-title Error: expect(locator) private-log',
    preview:{offsetMs:0,suites:report.suites.map(s=>s.name==='test:e2e'?{...s,state:'failed'}:s)}}
  for(const index of [7,8,9])run.jobs![index]={...run.jobs![index],state:'skipped',timing:undefined}
  const profile=profileOf(run)
  assert.equal(reproduce(profile.reproduction!),'npm run build && npm run test:e2e -- tests/browser.spec.ts:123')
  assert.deepEqual(profile.reproduction?.stopped,['gate','deploy','verify'])
  assert.doesNotMatch(JSON.stringify(profile),/private-title|private-log|private-branch/)
  run.jobs![6]={...run.jobs![6],detail:'tests/other.spec.ts:13:1; echo wrong'}
  assert.equal(profileOf(run).reproduction?.file,null)
  assert.equal(profileOf({...run,projectId:'gh-2'}).reproduction,undefined)
})
