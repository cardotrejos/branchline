import * as Result from 'effect/Result'
import * as S from 'effect/Schema'
import {deployment,item,nativeThread,outcome,project,pull,runSchema} from './model.ts'
import type {Dashboard,Detail,Project} from './model.ts'
import {progress} from './transfer'
import {dailyIndex,periodStats,type Period} from './activity.ts'
import {attentionFor,latestDeployments} from './attention.ts'

const id=project.fields.id
export const ref=S.Struct({type:S.Literals(['pull','issue','run','deployment']),id,projectId:id,attempt:runSchema.fields.attempt})
export type Selection=typeof ref.Type
// Only opaque identities go in a shared fragment. Do not copy local
// search text, repository names, filters or credentials to a private link.
export function selectionHash(item:Selection){
  return '#'+item.type+'/'+item.projectId+'/'+item.id+(item.type==='run'?'/'+item.attempt:'')
}
export function readHash(hash:string):Selection|null{
  if(!hash.startsWith('#')||hash.length>240)return null
  const [type,projectId,id,num]=hash.slice(1).split('/')
  const result=S.decodeUnknownResult(ref)({type,id,projectId,attempt:type==='run'?Number(num):0})
  if(Result.isFailure(result)||selectionHash(result.success)!==hash)return null
  return result.success
}
export const overviewQuery=S.Struct({
  project:S.String.check(S.isPattern(/^[a-zA-Z0-9-]{0,100}$/)),
  kind:S.Literals(['','run','pull','deployment','approval']),
  days:S.Literals(['7','14','30']),
  take:S.String.check(S.isPattern(/^[1-9]\d{0,4}$/)),
  focus:S.NullOr(ref)
})
export type OverviewQuery=typeof overviewQuery.Type
const name=S.Struct({id,name:project.fields.name})
const pin=S.Struct({...name.fields,source:project.fields.source})
const row=S.Struct({ref,project:S.String,title:S.String,label:S.String,reason:S.String,at:S.String})
const recent=S.Struct({ref,project:S.String,environment:S.String,state:outcome,at:S.String})
const day=S.Struct({date:S.String,passed:S.Number,failed:S.Number,other:S.Number,total:S.Number})
const array=<A extends S.Top>(schema:A)=>S.mutable(S.Array(schema))

// A focused read includes the requested record and just the relationships
// that its inspector renders. Other attempts never carry job trees.
export const evidence=S.Struct({
  project,local:S.Boolean,pulls:array(pull),closedPulls:array(pull),issues:array(item),closedIssues:array(item),
  runs:array(runSchema),deployments:array(deployment),threads:array(nativeThread),decisions:S.Record(S.String,S.String)
})
export const syncState=S.Struct({connected:S.Boolean,requested:S.NullOr(S.String),error:S.Boolean})
export const syncReport=S.Struct({...syncState.fields,progress:S.optional(progress)})
export const frameSchema=S.Struct({
  owner:S.String,lastImport:S.NullOr(S.String),sync:syncState,openPulls:S.Number,local:S.Boolean,
  gitEnabled:S.Boolean,personal:S.optional(S.Boolean),pins:S.Array(pin),options:S.Array(pin),detail:S.NullOr(evidence)
})
export const overviewSchema=S.Struct({
  ...frameSchema.fields,query:overviewQuery,rows:S.Array(row),recent:S.Array(recent),
  totals:S.Struct({all:S.Number,run:S.Number,pull:S.Number,deployment:S.Number,approval:S.optional(S.Number)}),
  activity:S.Struct({buckets:array(day),count:S.Number,passed:S.Number,failed:S.Number,rate:S.NullOr(S.Number)})
})
export type OverviewData=typeof overviewSchema.Type
export type Evidence=typeof evidence.Type
export type Brief=typeof pin.Type
export type Selected=Exclude<Detail,{type:'project'}>

export function reference(detail:Selected):Selection{
  return {id:detail.entry.id,projectId:detail.entry.projectId,type:detail.type,attempt:detail.type==='run'?detail.entry.attempt:0}
}

type Records=Pick<Dashboard,'runs'|'pulls'|'closedPulls'|'issues'|'closedIssues'|'deployments'>
export function resolveSelection(data:Records,selection:Selection):Selected|null{
  const matches=(entry:{id:string;projectId:string})=>entry.id===selection.id&&entry.projectId===selection.projectId
  switch(selection.type){
    case 'run':{
      const entry=data.runs.find(r=>matches(r)&&r.attempt===selection.attempt)
      return entry?{type:'run',entry}:null
    }
    case 'deployment':{
      const entry=data.deployments.find(matches)
      return entry?{type:'deployment',entry}:null
    }
    case 'pull':{
      const entry=data.pulls.find(matches)??data.closedPulls.find(matches)
      return entry?{type:'pull',entry}:null
    }
    case 'issue':{
      const entry=data.issues.find(matches)??data.closedIssues.find(matches)
      return entry?{type:'issue',entry}:null
    }
  }
}

function inspect(data:Dashboard,projects:Map<string,Project>,focus:Selection):Evidence|null{
  const p=projects.get(focus.projectId)
  const selected=resolveSelection(data,focus)
  if(!p||!selected)return null
  const id=focus.id
  const run=selected.type==='run'?selected.entry:null
  const dep=selected.type==='deployment'?selected.entry:null
  const head=selected.type==='pull'?selected.entry.head:dep?.sha
  const conversation=selected.type==='pull'||selected.type==='issue'
  const runs=data.runs.filter(r=>r.projectId===p.id&&(run?r.id===id||r.id===run.retryOf||r.retryOf===id:
    r.sha===head&&(!dep?.runId||dep.runId===r.id))).map(r=>run&&r.id===id?r:{...r,jobs:undefined})
  const previous=dep?data.deployments.filter(d=>d.projectId===p.id&&d.environment===dep.environment&&!!d.url===!!dep.url&&d.createdAt<dep.createdAt)
    .sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,4):[]
  const pulls=data.pulls.filter(pr=>pr.projectId===p.id&&(run?pr.head===run.sha:selected.type==='pull'&&pr.id===id))
  return {
    project:p,local:data.local,runs,pulls,
    deployments:dep?[dep,...previous]:run?data.deployments.filter(d=>d.projectId===p.id&&d.runId===id):[],
    closedPulls:selected.type==='pull'?data.closedPulls.filter(pr=>pr.id===id):[],
    issues:selected.type==='issue'?data.issues.filter(i=>i.id===id):[],
    closedIssues:selected.type==='issue'?data.closedIssues.filter(i=>i.id===id):[],
    threads:conversation?data.threads.filter(t=>t.id===id&&t.projectId===p.id):[],
    decisions:Object.fromEntries(pulls.map(pr=>[pr.id,data.decisions[pr.id]]))
  }
}

function scope(){
  const queues:Record<OverviewQuery['kind'],(typeof row.Type)[]>={'':[],pull:[],run:[],deployment:[],approval:[]}
  return {queues,recent:[] as (typeof recent.Type)[]}
}
export function overviewIndex(data:Dashboard,blocked:ReadonlySet<string>,daily=dailyIndex(data.runs,data.syncedAt)){
  const projects=new Map(data.projects.map(p=>[p.id,p]))
  const options=data.projects.map(({id,name,source})=>({id,name,source})).sort((a,b)=>a.name.localeCompare(b.name))
  const pins=data.pins.flatMap(id=>{
    const p=projects.get(id)
    return p?[{id,name:p.name,source:p.source}]:[]
  })
  const all=scope()
  const scopes=new Map<string,ReturnType<typeof scope>>([['',all]])
  function group(id:string){
    let value=scopes.get(id)
    if(!value){value=scope();scopes.set(id,value)}
    return value
  }
  const deployments=latestDeployments(data.deployments)
  for(const a of attentionFor(data,blocked,deployments)){
    const project=projects.get(a.entry.projectId)!.name
    const review=a.type==='run'&&a.entry.source==='branchline'&&a.entry.review?.state==='waiting'
    const title=review?'Deploy '+a.entry.sha.slice(0,8)+' to '+a.entry.review!.target:a.type==='pull'?a.entry.title:a.type==='run'?(a.entry.source==='branchline'?a.entry.title:a.entry.name):a.entry.environment
    const label=a.type==='pull'?'#'+a.entry.number:a.entry.branch||a.entry.sha?.slice(0,7)||''
    const entry={ref:reference(a),project,title,label,reason:a.reason,at:a.entry.updatedAt}
    for(const g of [all,group(a.entry.projectId)]){
      g.queues[''].push(entry)
      g.queues[review?'approval':a.type==='run'&&a.entry.intent?.state==='unknown'?'deployment':a.type].push(entry)
    }
  }
  for(const d of deployments){
    const p=projects.get(d.projectId)
    if(!p)continue
    for(const g of [all,group(p.id)])if(g.recent.length<5)g.recent.push({
      ref:reference({type:'deployment',entry:d}),project:p.name,environment:d.url?d.environment+' · Alchemy':d.environment,state:d.state,at:d.createdAt
    })
  }
  return {projects,options,pins,scopes,daily,blocked}
}

export type OverviewIndex=ReturnType<typeof overviewIndex>
export function frameFor(data:Dashboard,index:OverviewIndex,focus:Selection|null){
  const {pins,options,projects}=index
  const {owner,lastImport,sync,local,gitEnabled}=data
  return {owner,lastImport,sync,local,gitEnabled,personal:data.personal,openPulls:data.pulls.length,pins,options,
    detail:focus?inspect(data,projects,focus):null}
}

export function overviewFor(data:Dashboard,index:OverviewIndex,query:OverviewQuery):OverviewData{
  const {projects}=index
  const {kind,days,focus}=query
  const id=projects.has(query.project)?query.project:''
  const g=index.scopes.get(id)??scope()
  const rates=id?data.projectRates[id]:data.rates
  return {...frameFor(data,index,focus),query:{...query,project:id},
    totals:{all:g.queues[''].length,run:g.queues.run.length,pull:g.queues.pull.length,deployment:g.queues.deployment.length,...(g.queues.approval.length?{approval:g.queues.approval.length}:{})},
    rows:g.queues[kind].slice(0,Number(query.take)),recent:g.recent,
    activity:{...periodStats(index.daily,id,Number(days) as Period),rate:rates?.[days]??null}}
}
