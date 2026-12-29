import {createHash} from 'node:crypto'
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises'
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
const listing=S.Struct({pairs:S.Array(S.Struct({
  id:S.NonEmptyString,target:S.Literals(browserProjects),disposition:S.Literal('run')
}))})
const report=S.Struct({schemaVersion:S.Literal('report-1'),run:S.Struct({
  status:S.String,exitCode:S.Number,results:S.Array(S.Struct({
    id:S.NonEmptyString,targetId:S.Literals(browserProjects),status:S.String,selected:S.Boolean,
    attempts:S.Array(S.Struct({index:S.Number,status:S.String,durationMs:S.Number,cleanup:S.String}))
  }))
})})
export type Case={id:string;project:Project;ms:number;ok:boolean}
export function readCases(raw:string):Case[]{
  const {run}=S.decodeUnknownSync(report)(JSON.parse(raw))
  return run.results.filter(row=>row.selected).map(row=>{
    const first=row.attempts[0]
    return {id:row.targetId+'/'+row.id,project:row.targetId,ms:first?.durationMs??0,
      ok:run.exitCode===0&&run.status==='passed'&&row.status==='passed'&&row.attempts.length===1&&
        first.index===0&&first.status==='passed'&&first.cleanup==='complete'}
  })
}
export const casesDigest=(rows:readonly Case[])=>createHash('sha256').update(JSON.stringify(rows.map(r=>r.id).sort())).digest('hex')
export function sameCases(expected:readonly Case[],actual:readonly Case[]){
  const ids=new Set(expected.map(row=>row.id))
  return !!ids.size&&expected.length===ids.size&&actual.length===ids.size&&actual.every(row=>row.ok&&ids.delete(row.id))
}
export const listCases=Effect.fn('preview.discover')(function*(){
  const raw=yield* capture('node_modules/.bin/e2e',['list','--reporter=json'],undefined,{CI:'true'})
  const rows=yield* attempt(()=>S.decodeUnknownSync(listing)(JSON.parse(raw)).pairs.map(pair=>({
    id:pair.target+'/'+pair.id,project:pair.target,ms:0,ok:false})))
  yield* required(browserProjects.every(project=>rows.some(t=>t.project===project))&&new Set(rows.map(t=>t.id)).size===rows.length,
    'Review missing or duplicated e2e targets before distributing the suite.')
  return rows
})
type Measure={name:Suite;projects:Project[];rows:Case[];state:'failed'|'passed';startMs:number;readyMs:number;elapsedMs:number}
export const measure=Effect.fn('preview.measure')(function*(engine:Engine,mode:Mode,expected:readonly Case[],
    estimates:Weights=weights,silent=false){
  yield* io(()=>mkdir('.e2e',{recursive:true}))
  const root=yield* Effect.acquireRelease(io(()=>mkdtemp(join('.e2e','shards-'))),
    dir=>io(()=>rm(dir,{force:true,recursive:true})).pipe(Effect.orDie))
  const epoch=Date.now(),begin=performance.now(),now=()=>Math.round(performance.now()-begin)
  const launch=Effect.fn('preview.launch')(function*(name:Suite,projects:Project[]=[],lane=0,workers:1|2=1){
    const startMs=now()
    const output=join(root,'out-'+lane)
    const path=join(output,'report.json')
    const args=name==='test:e2e'?['--','--workers='+workers,'--reporter=line','--output='+output,
      ...(mode==='baseline'?[]:projects.map(p=>'--target='+p))]:[]
    const ok=yield* childExit('npm',['run',name,...args],{timeout:220_000,stdio:silent?'ignore':'inherit',
      env:{...process.env,...(projects.length?{CI:'true'}:{})}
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
