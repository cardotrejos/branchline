import {createHash} from 'node:crypto'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {browserProjects,previewReport,strict,suites} from '../shared/model.ts'
import type {Engine} from '../shared/engine.ts'
import {attempt,capture,childExit,io,required} from './runtime.ts'

type Project=typeof browserProjects[number]
const groups=['test:integration','test:github',...browserProjects] as const
type Group=typeof groups[number]
type Suite=typeof suites[number]
export type Weights=Record<Group,number>
export type Mode='baseline'|'balanced'
export const previewMode=(args:readonly string[]):Mode=>args.includes('--baseline')?'baseline':'balanced'

// One warm rehearsal, in milliseconds. Keep the plan fixed across regular
// checks and benchmarks so the benchmark measures the plan we ship.
export const weights:Weights={'test:integration':33733,'test:github':20344,dashboard:14065,
  'project-ci':6790,pipeline:4429,'sign-in':3861,install:1695,github:8539}
const browser=(name:Group):name is Project=>!name.startsWith('test:')
export function schedule(engine:Engine,estimates:Weights){
  const loads:[number,number,number]=[0,0,0]
  const lanes:Group[][]=[[],[],[]]
  for(const name of [...groups].sort((a,b)=>estimates[b]-estimates[a])){
    if(!Number.isSafeInteger(estimates[name])||estimates[name]<0||estimates[name]>900_000)throw Error('Invalid preview estimate.')
    const lane=engine.previewLane(loads)
    lanes[lane].push(name)
    loads[lane]+=Math.max(1,estimates[name])
  }
  return lanes
}
// Leave Blood's assignments intact. Give one lane that starts with independent
// browser projects a second slot. Even with multiple eligible lanes this adds
// at most one worker across the entire preview.
export function withBrowserWorkers(lanes:readonly Group[][]){
  const extra=lanes.findIndex(lane=>lane.length>1&&lane.every(browser))
  return lanes.map((lane,index)=>({lane,workers:index===extra?2 as const:1 as const}))
}
const testRow=S.Struct({projectName:S.Literals(browserProjects),expectedStatus:S.String,status:S.String,
  results:S.Array(S.Struct({status:S.String,duration:S.Number,retry:S.Number}))})
const listing=S.Struct({suites:S.Array(S.Unknown),errors:S.optional(S.Array(S.Unknown).check(S.isMaxLength(0)))})
const section=S.Struct({suites:S.optional(S.Array(S.Unknown)),specs:S.Array(S.Struct({
  id:S.NonEmptyString,tests:S.Array(testRow)}))})
export type Case={id:string;project:Project;ms:number;ok:boolean}
export function readCases(raw:string):Case[]{
  const root=S.decodeUnknownSync(listing)(JSON.parse(raw))
  const rows:Case[]=[]
  const queue=root.suites.slice()
  while(queue.length){
    const group=S.decodeUnknownSync(section)(queue.shift())
    queue.push(...(group.suites??[]))
    for(const spec of group.specs)for(const t of spec.tests){
      const first=t.results[0]
      rows.push({id:t.projectName+'/'+spec.id,project:t.projectName,ms:first?.duration??0,
        ok:t.status==='expected'&&t.expectedStatus==='passed'&&t.results.length===1&&first.status==='passed'&&first.retry===0})
    }
  }
  return rows
}
export const casesDigest=(rows:readonly Case[])=>createHash('sha256').update(JSON.stringify(rows.map(r=>r.id).sort())).digest('hex')
export function sameCases(expected:readonly Case[],actual:readonly Case[]){
  const ids=new Set(expected.map(row=>row.id))
  return !!ids.size&&expected.length===ids.size&&actual.length===ids.size&&actual.every(row=>row.ok&&ids.delete(row.id))
}
export const listCases=Effect.fn('preview.discover')(function*(){
  const raw=yield* capture('node_modules/.bin/playwright',['test','--list','--forbid-only','--reporter=json'])
  const rows=yield* attempt(()=>readCases(raw))
  yield* required(browserProjects.every(project=>rows.some(t=>t.project===project))&&new Set(rows.map(t=>t.id)).size===rows.length,
    'Review missing or duplicated Playwright projects before distributing the suite.')
  return rows
})
type Measure={name:Suite;projects:Project[];rows:Case[];state:'failed'|'passed';startMs:number;readyMs:number;elapsedMs:number}
export const measure=Effect.fn('preview.measure')(function*(engine:Engine,mode:Mode,expected:readonly Case[],
    estimates:Weights=weights,silent=false){
  const root=yield* Effect.acquireRelease(io(()=>mkdtemp(join(tmpdir(),'branchline-shards-'))),
    dir=>io(()=>rm(dir,{force:true,recursive:true})).pipe(Effect.orDie))
  const epoch=Date.now(),begin=performance.now(),now=()=>Math.round(performance.now()-begin)
  const launch=Effect.fn('preview.launch')(function*(name:Suite,projects:Project[]=[],lane=0,workers:1|2=1){
    const startMs=now()
    const path=join(root,'tests-'+lane+'.json')
    const args=name==='test:e2e'?['--','--forbid-only','--workers='+workers,'--reporter=line,json','--output='+join(root,'out-'+lane),
      ...(mode==='baseline'?[]:projects.map(p=>'--project='+p))]:[]
    const ok=yield* childExit('npm',['run',name,...args],{timeout:220_000,stdio:silent?'ignore':'inherit',
      env:{...process.env,...(projects.length?{PLAYWRIGHT_JSON_OUTPUT_FILE:path,PLAYWRIGHT_JSON_ONLY_FAILURES:'0'}:{})}
    }).pipe(Effect.match({onFailure:()=>false,onSuccess:r=>r.code===0}))
    const rows=projects.length?yield* io(signal=>readFile(path,{encoding:'utf8',signal})).pipe(Effect.flatMap(raw=>attempt(()=>readCases(raw))),
      Effect.orElseSucceed(()=>[] as Case[])):[]
    const complete=ok&&(!projects.length||sameCases(expected.filter(r=>projects.includes(r.project)),rows))
    const result:Measure={name,state:complete?'passed':'failed',projects,rows,elapsedMs:now()-startMs,startMs,readyMs:0}
    if(!silent)yield* Console.log(name,projects.join(' + '),result.state,result.elapsedMs+'ms')
    return result
  })
  const measured=mode==='baseline'?yield* Effect.forEach(suites,name=>launch(name,name==='test:e2e'?[...browserProjects]:[]),
    {concurrency:2}):(yield* Effect.forEach(withBrowserWorkers(schedule(engine,estimates)),({lane,workers},index)=>Effect.gen(function*(){
      const results:Measure[]=[]
      for(const name of lane)if(!browser(name))results.push(yield* launch(name))
      const group=lane.filter(browser)
      if(group.length)results.push(yield* launch('test:e2e',group,index,workers))
      return results
    }),{concurrency:3})).flat()
  const wallMs=now()
  const rows=measured.flatMap(m=>m.rows)
  const coverage=sameCases(expected,rows)
  const report=yield* S.decodeUnknownEffect(previewReport,strict)({version:1,epoch,suites:suites.map(name=>{
    const parts=measured.filter(v=>v.name===name)
    const startMs=Math.min(...parts.map(v=>v.startMs))
    const elapsedMs=Math.max(...parts.map(v=>v.startMs+v.elapsedMs))-startMs
    const ok=parts.length>0&&parts.every(p=>p.state==='passed')&&(name!=='test:e2e'||coverage)
    return {name,startMs,elapsedMs,readyMs:0,state:ok?'passed':'failed',...(name==='test:e2e'?{
      shards:parts.map(({rows,name:_,...p})=>({...p,tests:rows.length}))}:{})}
  })})
  const durations={...estimates}
  for(const s of measured)if(s.name!=='test:e2e')durations[s.name]=s.elapsedMs
  for(const project of browserProjects)durations[project]=rows.filter(t=>t.project===project).reduce((a,t)=>a+t.ms,0)
  return {report,mode,wallMs,durations,processMs:measured.reduce((sum,m)=>sum+m.elapsedMs,0),
    coverage,passed:report.suites.every(s=>s.state==='passed'),count:rows.length,digest:casesDigest(rows)}
},Effect.scoped)

export const runPreview=Effect.fn('preview.run')(function*(engine:Engine,mode:Mode,silent=false){
  return (yield* measure(engine,mode,yield* listCases(),weights,silent)).report
})

// Run in one isolated checks-only builder, using the exact same package,
// browser inventory and test commands. Preserve a failed leg without
// presenting a partial pair as a performance improvement.
export const pairedPreview=Effect.fn('preview.pair')(function*(engine:Engine,silent=false){
  const expected=yield* listCases()
  const first=yield* measure(engine,'baseline',expected,weights,silent)
  if(!first.passed)return first.report
  const second=yield* measure(engine,'balanced',expected,weights,silent)
  if(!second.passed)return second.report
  yield* required(first.coverage&&second.coverage&&first.digest===second.digest,'Browser case coverage changed.')
  const metrics=({wallMs,processMs}:typeof first)=>({wallMs,processMs})
  return yield* S.decodeUnknownEffect(previewReport,strict)({...second.report,trial:{
    baseline:metrics(first),balanced:metrics(second),tests:second.count,inventory:second.digest}})
})
