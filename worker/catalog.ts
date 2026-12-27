import * as Arr from 'effect/Array'
import {isSelf} from '../shared/pipeline'
import {ranges} from '../shared/activity'
import {frameFor,reference,type OverviewIndex} from '../shared/overview'
import {match,pageSize,sourceName,tabs,type Catalog,type Enrollment,type CatalogQuery,type CatalogRow,type ListPage,type SearchResults} from '../shared/catalog'
import type {Dashboard,Detail,Outcome,Project,Pull,Run} from '../shared/model'

type Enrollments=ReadonlyMap<string,Enrollment>
function projectFilter(p:Project,s:string,pinned:boolean,active:boolean,ci?:Enrollment){
  if(!s)return true
  if(s==='active')return active
  if(s==='enabled'||s==='paused')return ci===s
  if(s==='unconfigured')return p.source==='github'&&!p.archived&&!ci
  if(s==='pinned')return pinned
  if(s==='public')return !p.private
  if(s==='archived'||s==='fork'||s==='private')return p[s]
  return p.source===s
}
function pullFilter(p:Pull,s:string,blocked:ReadonlySet<string>){
  if(!s||s==='closed')return true
  if(s==='blocked')return blocked.has(p.id)
  if(s==='draft'||s==='conflicted')return p[s]
  return p.checks===s||p.review===s
}
function hasStatus(state:Outcome,s:string){
  return !s||s===state||s==='other'&&state!=='failed'&&state!=='passed'
}

export function catalogIndex(data:Dashboard){
  const history=new Map<string,Run[]>()
  const pulls=new Map<string,number>()
  for(const run of data.runs){
    if(!history.has(run.projectId))history.set(run.projectId,[])
    history.get(run.projectId)!.push(run)
  }
  for(const pr of data.pulls)pulls.set(pr.projectId,(pulls.get(pr.projectId)??0)+1)
  return {history,pulls}
}
type Index=ReturnType<typeof catalogIndex>

function ordered(data:Dashboard,index:OverviewIndex){
  const pins=new Set(data.pins)
  return [...data.pins.flatMap(id=>index.projects.get(id)??[]),...data.projects.filter(p=>!pins.has(p.id))]
}

function listFor(data:Dashboard,index:OverviewIndex,lookup:Index,section:ListPage,query:CatalogQuery,states?:Enrollments):typeof import('../shared/catalog').listing.Type{
  const {project:id,status,date,period,offset}=query
  const q=query.q.trim().replace(/^#/,'').toLowerCase()
  const name=(id:string)=>index.projects.get(id)?.name??''
  const include=(projectId:string,...parts:(string|number|null|undefined)[])=>
    (!id||projectId===id)&&(!q||match(q,name(projectId),...parts))
  let total=0,elapsed=0,measured=0
  // Retain one bounded fallback page if an earlier filter or a live deletion
  // makes the requested page disappear. No job trees enter list responses.
  const first:CatalogRow[]=[],page:CatalogRow[]=[]
  const add=(make:()=>CatalogRow)=>{
    if(total<pageSize)first.push(make())
    if(offset&&total>=offset&&total<offset+pageSize)page.push(make())
    total++
  }
  if(section==='projects'){
    for(const p of ordered(data,index)){
      const ci=states?.get(p.id)
      if(!projectFilter(p,status,data.pins.includes(p.id),lookup.history.has(p.id),ci))continue
      if(q&&!match(q,p.name,p.language,p.branch,p.owner))continue
      add(()=>({type:'project',entry:p,ci,pulls:lookup.pulls.get(p.id)??0,
        history:(lookup.history.get(p.id)??[]).slice(0,15).map(({id,state})=>({id,state}))}))
    }
  }else if(section==='pulls'){
    for(const p of status==='closed'?data.closedPulls:data.pulls){
      if(include(p.projectId,p.title,p.branch,p.author,p.number,p.head,...p.labels)&&pullFilter(p,status,index.blocked))
        add(()=>({type:'pull',entry:{...p,failedChecks:undefined},projectName:name(p.projectId),decision:data.decisions[p.id]??'Closed'}))
    }
  }else if(section==='runs'){
    const span=ranges.find(n=>String(n)===period)
    const available=span?new Set(index.daily.zero.slice(-span).map(bucket=>bucket.date)):null
    for(const r of id?lookup.history.get(id)??[]:data.runs){
      const included=status==='branchline'?r.runner==='cloudflare':status==='github'?r.source==='github':hasStatus(r.state,status)
      if(!included||date&&!r.startedAt.startsWith(date)||available&&!available.has(r.startedAt.slice(0,10)))continue
      if(q&&!include(r.projectId,r.name,r.number,r.title,r.sha,r.branch,r.event))continue
      if((r.state==='passed'||r.state==='failed')&&r.duration!==null){elapsed+=r.duration;measured++}
      add(()=>({type:'run',entry:{...r,jobs:undefined},projectName:name(r.projectId)}))
    }
  }else if(section==='deployments'){
    for(const d of data.deployments)if((status==='alchemy'?d.deployer==='alchemy':hasStatus(d.state,status))&&include(d.projectId,d.environment,d.actor,d.branch,d.sha))
      add(()=>({type:'deployment',entry:d,projectName:name(d.projectId)}))
  }else{
    for(const i of status==='closed'?data.closedIssues:data.issues){
      if(include(i.projectId,i.title,i.author,i.number,...i.labels)&&(status!=='own'||i.author===data.owner)&&(status!=='discussion'||i.comments>0))
        add(()=>({type:'issue',entry:i,projectName:name(i.projectId)}))
    }
  }
  return {section,total,from:page.length?offset:0,rows:page.length?page:first,
    average:measured?Math.round(elapsed/measured):null,hasClosed:!!data.threads.length}
}

function productionView(data:Dashboard,history:Run[],servingVersion?:string){
  const run=history.find(r=>r.runner==='cloudflare'&&!r.checksOnly&&(r.source==='branchline'||r.branch==='main'))
  // Never label an older receipt as live while a new upload awaits verification.
  const release=data.deployments.find(d=>d.projectId===run?.projectId&&d.state==='passed'&&
    (run?.source==='branchline'?!!d.url:servingVersion?d.id==='worker-'+servingVersion:data.local))
  const lastPromotion=history.find(r=>r.source==='branchline'&&!!r.artifact)
  const confirmed=run?.source!=='branchline'||!lastPromotion||release?.runId===lastPromotion.id
  const live=confirmed&&release?.sha&&!release.snapshot?{ref:reference({type:'deployment',entry:release}),sha:release.sha}:null
  if(!run)return {latest:null,live}
  const jobs=run.jobs??[]
  const stages=jobs.map(({name,state})=>({name,state}))
  const detail=run.review?.state==='waiting'?'Approval required':run.intent?.state==='reconciling'?'Checking the serving version':
    run.intent?.state==='unknown'?'Verify delivery':run.review?.state==='approved'&&run.state==='queued'?'Approved · Waiting for runner':
    run.state==='running'?jobs.filter(j=>j.state==='running').map(j=>j.name).join(' + '):
    run.state==='failed'?jobs.find(j=>j.state==='failed')?.name??'':''
  return {latest:{ref:reference({type:'run',entry:run}),number:run.number,sha:run.sha,state:run.state,detail,stages},live}
}

export function catalogFor(data:Dashboard,index:OverviewIndex,lookup:Index,query:CatalogQuery,servingVersion?:string,states?:Enrollments):Catalog{
  const {page,focus}=query
  const project=page==='project'?index.projects.get(query.project)??null:null
  const views=project?tabs(project):[]
  const tab=views.find(name=>name===query.tab)??views[0]??'runs'
  const section=page==='project'?project&&tab!=='code'?tab:null:page==='settings'?null:page
  const id=project?.id??''
  const counts={runs:lookup.history.get(id)?.length??0,pulls:lookup.pulls.get(id)??0,
    issues:project?data.issues.filter(i=>i.projectId===id).length:0,
    deployments:project?data.deployments.filter(d=>d.projectId===id).length:0}
  return {...frameFor(data,index,focus),page,project,focus,tab,counts,
    ...(project&&(isSelf(project)||project.source==='github'&&lookup.history.get(id)?.some(r=>r.source==='branchline'))&&tab==='runs'?{pipeline:productionView(data,lookup.history.get(id)??[],servingVersion)}:{}),
    listing:section?listFor(data,index,lookup,section,query,states):null,
    passkeys:data.passkeys,notices:page==='settings'?data.notices:[],
    githubProjects:data.projects.filter(p=>p.source==='github').length}
}

// Keep at most the first 35 matches at each rank, in the same order as the
// catalog. Queries stay in authenticated POST bodies and results contain refs.
export function searchFor(data:Dashboard,index:OverviewIndex,input:string):SearchResults{
  const q=input.trim().toLowerCase()
  const ranks=Array.from({length:4},()=>[] as SearchResults[number][])
  function add(entry:Detail,title:string,line:string,...keywords:(string|number|null)[]){
    if(!match(q,title,line,...keywords))return
    const rank=q&&title.toLowerCase()===q?0:q&&line.includes(' '+q+' ·')?1:title.toLowerCase().startsWith(q)?2:3
    if(ranks[rank].length>=35)return
    const p=entry.type==='project'?entry.entry:index.projects.get(entry.entry.projectId)!
    ranks[rank].push({title,line,source:p.source,projectId:p.id,ref:entry.type==='project'?null:reference(entry),
      state:entry.type==='run'||entry.type==='deployment'?entry.entry.state:null})
  }
  const name=(id:string)=>index.projects.get(id)?.name??''
  for(const p of ordered(data,index))add({type:'project',entry:p},p.name,'Project · '+sourceName[p.source],p.language,p.branch)
  if(q){
    for(const p of data.pulls)add({type:'pull',entry:p},p.title,'PR #'+p.number+' · '+name(p.projectId),p.author,p.head,p.branch)
    for(const i of data.issues)add({type:'issue',entry:i},i.title,'Issue #'+i.number+' · '+name(i.projectId),i.author)
    for(const r of data.runs)add({type:'run',entry:r},r.name,'Run #'+r.number+' · '+name(r.projectId)+' · '+r.sha.slice(0,7),r.branch,r.title,r.sha)
    for(const d of data.deployments)add({type:'deployment',entry:d},d.environment,'Deployment · '+name(d.projectId),d.branch,d.sha)
  }
  return Arr.take(ranks.flat(),35)
}
