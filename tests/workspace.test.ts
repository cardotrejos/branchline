import {distribution,elapsed,noReads,recordRead,timeline} from '../shared/timing.ts'
import {label,jobSummaries,failingChecks} from '../shared/ingest.ts'
import * as S from 'effect/Schema'
import {strict as assert} from 'node:assert'
import {test} from 'node:test'
import {readFileSync} from 'node:fs'
import {createEngine} from '../shared/engine.ts'
import {attentionFor as queue,latestDeployments} from '../shared/attention.ts'
import {activity,dailyIndex,periodStats,ranges} from '../shared/activity.ts'
import {overviewFor,overviewIndex,overviewSchema,reference,resolveSelection,readHash,selectionHash} from '../shared/overview.ts'
import {checkWorkspace,emptySnapshot,decodeSnapshot} from '../shared/model.ts'
import type {Dashboard,Project,Run,Deployment,Pull} from '../shared/model.ts'
import {outcomeOf,runUrl,prUrl} from '../shared/github.ts'
const engine=createEngine(new WebAssembly.Module(readFileSync('shared/engine.wasm')))
const attentionFor=(d:Parameters<typeof queue>[0])=>queue(d,engine.reviewsFor(d.pulls).blocked)
const now='2026-12-23T01:00:00Z'
const earlier='2026-12-22T23:59:59Z'
const old='2025-01-01T00:00:00Z'
const head='1'.repeat(40)
const project:Project={id:'gh-5',name:'one',branch:'main',head,source:'github',owner:'me',private:true,language:null,
  updatedAt:now,fork:false,archived:false}
const run:Run={id:'run-123',source:'github',name:'Verify',event:'push',sha:head,projectId:project.id,state:'failed',startedAt:earlier,
  title:'A test run',branch:'main',number:123,duration:15,attempt:1,updatedAt:now}
const dep:Deployment={id:'dep-1',projectId:project.id,environment:'preview',sha:head,branch:'main',createdAt:earlier,updatedAt:now,state:'failed',actor:null}
const pull:Pull={id:'pr-1',projectId:project.id,number:1,title:'A test',author:null,updatedAt:now,createdAt:old,labels:[],comments:1,branch:'edit',
  base:'main',head,draft:false,checks:'failed',review:'none',additions:0,deletions:0,files:0,conflicted:false}
const data={...emptySnapshot('me'),syncedAt:now,projects:[project],decisions:{'pr-1':'Checks failed'}}
test('only recent read durations enter a tab summary and p95 requires enough observations',()=>{
  assert.equal(distribution([]),null)
  assert.deepEqual(distribution([4,1,2,5]),{count:4,median:3,p95:null})
  let window=noReads
  for(let i=1;i<=70;i++)window=recordRead(window,'overview',i)
  assert.deepEqual(distribution(window.overview),{count:50,median:46,p95:68})
  assert.deepEqual(window.detail,[])
  assert.equal(noReads.overview.length,0)
})
test('job timelines count overlapping time once and exclude missing or reused measurements',()=>{
  const at=(ms:number)=>new Date(Date.parse(now)+ms).toISOString()
  const jobs=jobSummaries([[1000,4000],[0,3000],[2000,5000],[5000,8000],[5000,4000],[5000,9000]].map(([a,b],i)=>({
    name:'Step '+i,steps:[],conclusion:i===5?'skipped':'success',status:'completed',started_at:at(a),completed_at:at(b)
  })))
  assert.deepEqual(jobs[0].timing,{startMs:1000,elapsedMs:3000})
  assert.equal(jobs[4].timing,undefined)
  assert.equal(jobs[4].duration,null)
  assert.equal(jobs[5].timing,undefined)
  assert.deepEqual(timeline(jobs),{span:8000,parallel:3000,measured:4,peak:3})
  assert.deepEqual(timeline([jobs[2],{...jobs[0],reused:true}]),{span:5000,parallel:0,measured:1,peak:1})
  assert.deepEqual(timeline([]),{span:0,parallel:0,measured:0,peak:0})
  assert.deepEqual([0,10,1250,85500].map(elapsed),['0 ms','10 ms','1.25s','1m 25s'])
})
test('private links encode exact identities and reject extra or noncanonical content',()=>{
  for(const choice of [reference({type:'run',entry:run}),reference({type:'pull',entry:pull}),reference({type:'deployment',entry:dep})]){
    assert.deepEqual(readHash(selectionHash(choice)),choice)
  }
  for(const bad of ['#run/gh-1/run-5','#issue/gh-5/7/0','#run/gh-1/run-5/-1','#run/gh-1/run-5/1/extra',
    '#run/gh-1/run-5/01','#run/gh-1/run-5/9007199254740993','#pull/gh-1/key?secret=foo','#other/gh-1/pr-7','/issue/gh-1/issue-9'])
    assert.equal(readHash(bad),null)
})
test('UTC chart boundaries and aligned outcome and duration denominators',()=>{
  const entries:Run[]=[run,{...run,state:'skipped',duration:100},
    {...run,state:'passed',duration:3,startedAt:now},{...run,startedAt:old},{...run,startedAt:'2026-12-24T00:00:00Z'}]
  const chart=activity(entries,7,now)
  assert.equal(chart.duration,9)
  assert.equal(chart.count,3)
  assert.equal(chart.failed,1)
  assert.equal(chart.passed,1)
  assert.equal(chart.buckets.length,7)
  assert.equal(chart.buckets[5].other,1)
  assert.equal(chart.buckets[6].passed,1)
  assert.equal(activity([],30,now).duration,null)
})
test('metadata imports reject unknown extra fields, duplicates and missing references',()=>{
  assert.throws(()=>decodeSnapshot({...data,decisions:undefined,runs:[{...run,rawLogs:'sensitive'}]}),S.isSchemaError)
  const snapshot=decodeSnapshot({...emptySnapshot('me'),projects:[project],runs:[run]})
  assert.equal(checkWorkspace(snapshot).runs.length,1)
  assert.throws(()=>checkWorkspace({...snapshot,projects:[]}))
  assert.throws(()=>checkWorkspace({...snapshot,runs:[run,run]}))
  assert.throws(()=>checkWorkspace({...snapshot,projects:[project,project]}))
  assert.throws(()=>decodeSnapshot({...snapshot,rawLogs:'unwanted'}),S.isSchemaError)
  assert.throws(()=>decodeSnapshot({...snapshot,runs:[{...run,rawLogs:'unwanted'}]}),S.isSchemaError)
})
test('a recovered build, inactive branch and closed PR do not fill the attention queue',()=>{
  const passed={...run,id:'run-124',state:'passed' as const,startedAt:now}
  assert.equal(attentionFor({...data,runs:[run]}).length,1)
  assert.deepEqual(attentionFor({...data,runs:[run,passed,{...run,event:'pull_request'},{...run,branch:'old'}]}),[])
  assert.equal(attentionFor({...data,runs:[{...run,workflowId:7},{...passed,workflowId:8}]}).length,1)
  assert.equal(attentionFor({...data,runs:[run],projects:[{...project,archived:true}]}).length,0)
})
test('GitHub and Branchline report independently at the same commit and environment',()=>{
  const failed={...run,source:'branchline' as const,id:'cloud-old'}
  const passed={...run,state:'passed' as const,id:'run-next',startedAt:now}
  const resolved={...passed,source:'branchline' as const,name:'Build, test and deploy'}
  assert.deepEqual(attentionFor({...data,runs:[failed,passed]}).map(a=>a.entry.id),[failed.id])
  assert.deepEqual(attentionFor({...data,runs:[failed,resolved]}),[])
  assert.equal(attentionFor({...data,runs:[failed],pulls:[pull]}).length,2)
  const managed={...dep,id:'worker-test',url:'https://bl-gh-5.sample.workers.dev',state:'passed' as const,createdAt:now}
  assert.deepEqual(attentionFor({...data,deployments:[dep,managed]}).map(a=>a.entry.id),[dep.id])
})
test('an open PR is counted once with the current decision even when its build also failed',()=>{
  assert.deepEqual(attentionFor({...data,runs:[run],pulls:[pull]}).map(item=>item.type),['pull'])
  assert.deepEqual(attentionFor({...data,runs:[run],pulls:[{...pull,draft:true}]}),[])
})
test('a more recent deployment takes precedence over older status updates, grouped per environment',()=>{
  const promoted={...dep,id:'dep-2',state:'passed' as const,createdAt:now}
  const failed={...dep,id:'dep-3',environment:'production'}
  const historical={...dep,id:'dep-4',environment:'retired',createdAt:old}
  const deployments=[dep,promoted,failed,historical]
  assert.equal(latestDeployments(deployments).length,3)
  assert.deepEqual(attentionFor({...data,deployments}).map(item=>item.entry.id),['dep-3'])
})
test('GitHub states and deep links are normalized',()=>{
  assert.equal(outcomeOf('FAILURE'),'failed')
  assert.equal(outcomeOf('timed_out'),'failed')
  assert.equal(outcomeOf('SUCCESS'),'passed')
  assert.equal(outcomeOf('IN_PROGRESS'),'running')
  assert.equal(outcomeOf('INACTIVE'),'canceled')
  assert.equal(outcomeOf(null),'unknown')
  assert.equal(runUrl(project,{...run,attempt:3}),'https://github.com/me/one/actions/runs/123/attempts/3')
  assert.equal(prUrl(project,pull),'https://github.com/me/one/pull/1')
})
test('metadata labels exclude access-bearing URLs and control characters',()=>{
  assert.equal(label('Work\nitem'), 'Work item')
  assert.equal(label('Preview https://example.invalid/p?q=one'),'Preview [link omitted]')
  assert.equal(label('Detail https://example.invalid/commit'),'Detail https://example.invalid/commit')
})
test('check rollups include failed jobs and external statuses without passing or duplicate names',()=>{
  assert.deepEqual(failingChecks([
    {name:'Linux',status:'COMPLETED',conclusion:'TIMED_OUT'},
    {context:'Preview',state:'ERROR'},
    {context:'Linux',state:'FAILURE'},
    {name:'iOS',status:'IN_PROGRESS',conclusion:null},
    {context:'Type check',state:'SUCCESS'}
  ]),['Linux','Preview'])
})

test('metadata timestamps require valid calendar dates and a timezone',()=>{
  for(const syncedAt of ['2025-02-29T00:00:00Z','2026-01-30T24:00:00Z','2026-02-01T01:01:01','yesterday'])
    assert.throws(()=>decodeSnapshot({...emptySnapshot('me'),syncedAt}),S.isSchemaError)
  const syncedAt='2024-02-29T12:03:12-05:00'
  assert.equal(decodeSnapshot({...emptySnapshot('me'),syncedAt}).syncedAt,syncedAt)
})

test('overview filters, seven-row queue and inspector are consistent with the full read',()=>{
  const runs=Array.from({length:73},(_,i)=>({...run,id:'run-'+i,name:'Check '+i,
    jobs:[{name:'Job '+i,duration:1,state:'failed' as const,steps:[]}]}))
  const dashboard:Dashboard={...data,runs,pulls:[{...pull,head:'2'.repeat(40)}],deployments:[dep],pins:[project.id],
    local:false,gitEnabled:false,passkeys:0,threads:[],closedIssues:[],closedPulls:[],lastImport:now,
    sync:{requested:null,error:false,connected:false},rates:{'14':0},projectRates:{[project.id]:{'14':0}}}
  const index=overviewIndex(dashboard,engine.reviewsFor(dashboard.pulls).blocked)
  const q={project:project.id,days:'14' as const,kind:'run' as const,take:'7',focus:null}
  const page=overviewFor(dashboard,index,q)
  assert.equal(page.detail,null)
  assert.equal(page.activity.count,73)
  assert.equal(page.activity.rate,0)
  assert.equal(page.rows.length,7)
  assert.equal(page.totals.run,73)
  assert.deepEqual(page.rows.map(r=>r.ref.id),attentionFor(dashboard).filter(a=>a.type==='run').slice(0,7).map(r=>r.entry.id))
  assert.doesNotMatch(JSON.stringify(page),/Job [0-9]|"jobs"/)
  const focus=page.rows[0].ref
  const inspect=overviewFor(dashboard,index,{...q,focus})
  const decoded=S.decodeUnknownSync(overviewSchema)(JSON.parse(JSON.stringify(inspect)))
  assert.ok(decoded.detail)
  assert.deepEqual(resolveSelection(decoded.detail,focus)?.entry,runs[0])
  assert.equal(overviewFor(dashboard,index,{...q,focus:{...focus,attempt:2}}).detail,null)
  const linked=overviewFor(dashboard,index,{...q,focus:reference({type:'deployment',entry:dep})})
  assert.equal(linked.detail?.runs.length,runs.length)
  assert.ok(linked.detail?.runs.every(r=>!r.jobs))
})

test('one UTC index matches the reference scan for every period, scope and outcome',()=>{
  const runs=Array.from({length:3000},(_,i)=>({...run,projectId:'gh-'+i%15,
    startedAt:new Date(Date.parse(now)-(i%37)*86_400_000).toISOString(),
    state:(['passed','failed','queued','unknown','skipped','canceled','running'] as const)[i%7]}))
  const daily=dailyIndex(runs,now)
  for(const project of ['',...Array.from({length:16},(_,i)=>'gh-'+i)])for(const days of ranges){
    const rows=project?runs.filter(r=>r.projectId===project):runs
    const {buckets,count,passed,failed}=activity(rows,days,now)
    assert.deepEqual(periodStats(daily,project,days),{buckets,count,passed,failed})
  }
})
