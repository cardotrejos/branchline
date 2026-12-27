import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {byStart,recentFirst,snapshotLimits,type Deployment,type Issue,type Project,type Pull,type Run,type Snapshot} from '../shared/model'
import {jobPage,jobSummaries,label,matchesInventory,rawRun,workflowPage,workflowRun,failingChecks} from '../shared/ingest'
import {outcomeOf} from '../shared/github'
import type {Env} from './common'
import type {Focus} from './github-focus'
import {engine} from './refresh'
import {account,githubId,GithubFailure,readGitHub,type Registration} from './github-api'

const maybe=S.NullOr(S.String)
const repository=S.Struct({id:githubId,node_id:S.NonEmptyString,name:S.NonEmptyString,owner:account,
  private:S.Boolean,fork:S.Boolean,archived:S.Boolean,updated_at:S.String,pushed_at:maybe,
  language:S.optional(maybe),default_branch:S.String})
const inventoryPage=S.Struct({total_count:S.Number,repositories:S.Array(repository)})
export type Member={node:string;project:Project}
export const listMembers=Effect.fn('github.members')(function*(env:Env,auth:string,registration:Registration,previous:Snapshot){
  const seen=new Set<number>()
  const nodes=new Set<string>()
  const known=new Map(previous.projects.map(p=>[p.id,p]))
  const items:Member[]=[]
  let count=0
  for(let page=1;page<=Math.ceil(snapshotLimits.projects/100);page++){
    const response=yield* readGitHub(env,'Repository list','/installation/repositories?per_page=100&page='+page,inventoryPage,auth)
    if(page===1)count=response.total_count
    if(count>snapshotLimits.projects||count!==response.total_count||response.repositories.length!==Math.min(100,count-seen.size))
      return yield* Effect.fail(new GithubFailure('Incomplete project list'))
    for(const r of response.repositories){
      if(r.owner.login!==registration.owner||r.owner.id!==registration.account||r.owner.type!=='User'||
        seen.has(r.id)||nodes.has(r.node_id)||!/^[\w.-]+$/.test(r.name)||r.name==='..'||r.name==='.')
        return yield* Effect.fail(new GithubFailure('Project identity'))
      seen.add(r.id)
      nodes.add(r.node_id)
      const id='gh-'+r.id
      const old=known.get(id)
      const updatedAt=r.pushed_at??r.updated_at
      items.push({node:r.node_id,project:{id,owner:r.owner.login,source:'github',name:r.name,
        language:r.language===undefined?old?.language??null:r.language,
        branch:r.default_branch,private:r.private,fork:r.fork,archived:r.archived,updatedAt,
        head:old&&updatedAt===old.updatedAt&&old.branch===r.default_branch?old.head:null}})
    }
    if(seen.size===count)return items.sort((a,b)=>a.project.name.localeCompare(b.project.name))
  }
  return yield* Effect.fail(new GithubFailure('Incomplete project list'))
})

const actor=S.NullOr(S.Struct({login:S.String}))
const named=S.Struct({name:S.String})
const total=S.Struct({totalCount:S.Number})
const work=S.Struct({number:githubId,title:S.String,createdAt:S.String,updatedAt:S.String,author:actor,
  comments:total,labels:S.Struct({nodes:S.Array(named)})})
const context=S.Union([S.Struct({name:S.String,status:S.String,conclusion:maybe}),S.Struct({context:S.String,state:S.String})])
const rollup=S.NullOr(S.Struct({state:S.String,contexts:S.Struct({nodes:S.Array(context)})}))
const pull=S.Struct({...work.fields,headRefName:S.String,baseRefName:S.String,baseRefOid:S.String,headRefOid:S.String,
  isDraft:S.Boolean,reviewDecision:maybe,additions:S.Number,deletions:S.Number,changedFiles:S.Number,mergeable:S.String,
  commits:S.optional(S.Struct({nodes:S.Array(S.Struct({commit:S.Struct({statusCheckRollup:rollup})}))}))})
const deployment=S.Struct({id:S.String,environment:maybe,commitOid:maybe,createdAt:S.String,
  latestStatus:S.NullOr(S.Struct({state:S.String,createdAt:S.String})),creator:actor})
const connection=<A extends S.Top>(node:A)=>S.Struct({totalCount:S.Number,nodes:S.Array(node)})
const projectWork=S.Struct({id:S.String,databaseId:githubId,name:S.String,owner:S.Struct({login:S.String}),
  primaryLanguage:S.NullOr(named),pushedAt:maybe,updatedAt:S.String,isPrivate:S.Boolean,isArchived:S.Boolean,
  issues:connection(work),pullRequests:connection(pull),deployments:connection(deployment)})
const graph=S.Struct({data:S.optional(S.Unknown),errors:S.optional(S.Array(S.Struct({type:S.optional(S.String),
  path:S.optional(S.Array(S.Union([S.String,S.Number])))})))})
const nodes=S.Struct({nodes:S.Array(projectWork)})
const summary='number title createdAt updatedAt author {login} comments {totalCount} labels(first:10){nodes{name}}'
// Read only the last check rollup for each head. No diff, PR/issue bodies,
// comments, actions output, artifacts, commit messages or source fields.
const query=(includeChecks:boolean)=>'query Branchline($ids:[ID!]!){nodes(ids:$ids){... on Repository{'+
 'id databaseId name owner{login} isPrivate isArchived primaryLanguage{name} pushedAt updatedAt '+
 'pullRequests(first:50 states:OPEN orderBy:{field:UPDATED_AT direction:DESC}){totalCount nodes{'+summary+
 ' headRefName headRefOid baseRefName baseRefOid isDraft reviewDecision additions deletions changedFiles mergeable '+
 (includeChecks?'commits(last:1){nodes{commit{statusCheckRollup{state '+
 ' contexts(first:50){nodes{... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}}':'')+'}} '+
 'issues(first:50 states:OPEN orderBy:{field:UPDATED_AT direction:DESC}){totalCount nodes{'+summary+'}} '+
 'deployments(first:20 orderBy:{field:CREATED_AT direction:DESC}){totalCount nodes{id environment commitOid createdAt latestStatus{state createdAt} creator{login}}} '+
 '}}}'
function issue(x:typeof work.Type,projectId:string,prefix:string):Issue{
  return {id:[prefix,projectId,x.number].join('-'),projectId,number:x.number,title:label(x.title),author:x.author?.login??null,
    createdAt:x.createdAt,updatedAt:x.updatedAt,labels:x.labels.nodes.map(l=>label(l.name)),comments:x.comments.totalCount}
}
function normalize(member:Member,r:typeof projectWork.Type,previous:ReadonlyMap<string,Deployment>){
  const projectId=member.project.id
  const updatedAt=r.pushedAt??r.updatedAt
  const project={...member.project,updatedAt,language:r.primaryLanguage?.name??null,
    private:r.isPrivate,archived:r.isArchived,head:updatedAt===member.project.updatedAt?member.project.head:null}
  const pulls=r.pullRequests.nodes.map((x):Pull=>{
    const checks=x.commits?.nodes[0]?.commit.statusCheckRollup
    return {...issue(x,projectId,'pr'),branch:label(x.headRefName),base:label(x.baseRefName),baseSha:x.baseRefOid,head:x.headRefOid,
      draft:x.isDraft,checks:outcomeOf(checks?.state),failedChecks:failingChecks(checks?.contexts.nodes??[]),
      review:x.reviewDecision==='APPROVED'?'approved':x.reviewDecision==='CHANGES_REQUESTED'?'changes':
        x.reviewDecision==='REVIEW_REQUIRED'?'requested':'none',additions:x.additions,deletions:x.deletions,
      files:x.changedFiles,conflicted:x.mergeable==='CONFLICTING'}
  })
  const issues=r.issues.nodes.map(x=>issue(x,projectId,'issue'))
  const deployments=r.deployments.nodes.map((x):Deployment=>{
    const id='dep-'+Array.from(new TextEncoder().encode(x.id).slice(0,47),b=>b.toString(16).padStart(2,'0')).join('')
    const last=previous.get(id)
    return {id,projectId,environment:label(x.environment)||'Default',actor:x.creator?.login??null,
      branch:last?.projectId===projectId?last.branch:'',sha:x.commitOid,createdAt:x.createdAt,
      updatedAt:x.latestStatus?.createdAt??x.createdAt,state:outcomeOf(x.latestStatus?.state)}
  })
  const notices:string[]=[]
  if(r.pullRequests.totalCount>50)notices.push(r.name+' shows its latest 50 open pull requests.')
  if(r.issues.totalCount>50)notices.push(r.name+' shows its latest 50 open issues.')
  return {project,pulls,issues,deployments,notices}
}
export type ProjectUpdate=ReturnType<typeof normalize>&{runs?:Run[]}
// On a private repository, dereferencing a GraphQL Commit may require
// Contents. The check-run and combined status endpoints have independent
// read grants. Match the exact head and reject cross-repository responses.
const headChecks=S.Struct({total_count:S.Number,check_runs:S.Array(S.Struct({
  head_sha:S.String,name:S.String,status:S.String,conclusion:maybe}))})
const headStatus=S.Struct({sha:S.String,total_count:S.Number,repository:S.Struct({id:githubId,
  name:S.String,owner:S.Struct({login:S.String})}),statuses:S.Array(S.Struct({context:S.String,state:S.String}))})
const inaccessible=(error:GithubFailure)=>(error.status===404||error.status===422)&&!error.minimum
const checkHead=Effect.fn('github.headChecks')(function*(env:Env,auth:string,p:Project,head:string){
  if(!/^[0-9a-f]{40}$/.test(head))return yield* Effect.fail(new GithubFailure('Pull request head'))
  const prefix='/repos/'+encodeURIComponent(p.owner)+'/'+encodeURIComponent(p.name)+'/commits/'+head
  const [checks,status]=yield* Effect.all([
    readGitHub(env,'Check runs',prefix+'/check-runs?filter=latest&per_page=100',headChecks,auth)
      .pipe(Effect.catchIf(inaccessible,()=>Effect.succeed(null))),
    readGitHub(env,'Commit status',prefix+'/status?per_page=100',headStatus,auth)
      .pipe(Effect.catchIf(inaccessible,()=>Effect.succeed(null)))
  ],{concurrency:2})
  if(status&&(status.sha!==head||!matchesInventory(p,status.repository))||checks?.check_runs.some(c=>c.head_sha!==head))
    return yield* Effect.fail(new GithubFailure('Project identity',409))
  const contexts=[...checks?.check_runs??[],...status?.statuses??[]]
  const states=contexts.map(c=>outcomeOf('state' in c?c.state:c.conclusion??c.status))
  const partial=!checks||!status||checks.total_count>checks.check_runs.length||status.total_count>status.statuses.length
  return {checks:engine.githubChecks(states,partial),failedChecks:failingChecks(contexts).slice(0,50)}
})
const fields=new Set(['pullRequests','headRefOid','baseRefOid','changedFiles','additions','deletions','reviewDecision','mergeable',
  'commits','statusCheckRollup','deployments','commitOid','issues','primaryLanguage','labels','comments'])
export const openWork=Effect.fn('github.work')(function*(env:Env,auth:string,members:Member[],snapshot:Snapshot,
  plans:readonly (Focus|null)[]){
  const read=(includeChecks:boolean)=>readGitHub(env,'Project metadata','/graphql',graph,auth,
    {query:query(includeChecks),variables:{ids:members.map(m=>m.node)}})
  const publicOnly=members.every(m=>!m.project.private)
  let result=yield* read(publicOnly)
  if(publicOnly&&result.errors?.some(e=>e.type==='FORBIDDEN'))result=yield* read(false)
  if(result.errors?.length){
    const type=result.errors[0].type
    if(type==='RATE_LIMITED')return yield* Effect.fail(new GithubFailure('Project metadata',429,300))
    if(type==='FORBIDDEN'){
      const field=result.errors[0].path?.findLast(x=>typeof x==='string'&&fields.has(x))
      return yield* Effect.fail(new GithubFailure('Project metadata scope'+(field?' · '+field:''),403))
    }
    if(type==='NOT_FOUND')return yield* Effect.fail(new GithubFailure('Project identity',404))
    return yield* Effect.fail(new GithubFailure('Project query'))
  }
  const data=yield* S.decodeUnknownEffect(nodes)(result.data).pipe(Effect.mapError(()=>new GithubFailure('Project response')))
  if(data.nodes.length!==members.length)return yield* Effect.fail(new GithubFailure('Incomplete project response'))
  const previous=new Map(snapshot.deployments.map(d=>[d.id,d]))
  const out:ProjectUpdate[]=[]
  for(const [i,r] of data.nodes.entries()){
    const m=members[i]
    if(r.id!==m.node||'gh-'+r.databaseId!==m.project.id||r.owner.login!==m.project.owner||r.name!==m.project.name)
      return yield* Effect.fail(new GithubFailure('Project identity',409))
    if(r.pullRequests.nodes.length!==Math.min(50,r.pullRequests.totalCount)||r.issues.nodes.length!==Math.min(50,r.issues.totalCount)||
      r.deployments.nodes.length!==Math.min(20,r.deployments.totalCount))
      return yield* Effect.fail(new GithubFailure('Incomplete project response'))
    out.push(normalize(m,r,previous))
  }
  const known=new Map(snapshot.pulls.map(p=>[p.id,p]))
  const missing=out.flatMap((update,i)=>update.pulls.flatMap((pull,j)=>{
    const old=known.get(pull.id)
    const same=old?.projectId===pull.projectId
    const changed=same&&(old.head!==pull.head||old.base!==pull.base||old.branch!==pull.branch||
      old.baseSha!==undefined&&old.baseSha!==pull.baseSha)
    const prior=changed?{base:old.base,baseSha:old.baseSha,branch:old.branch,head:old.head}:same?old.prior:undefined
    if(prior)update.pulls[j]=pull={...pull,prior}
    if(data.nodes[i].pullRequests.nodes[j].commits)return []
    const heads=plans[i]?.heads
    if(heads&&same&&!changed&&old.baseSha===pull.baseSha&&!heads.includes(pull.head)){
      update.pulls[j]={...pull,checks:old.checks,failedChecks:old.failedChecks}
      return []
    }
    return [{update,j,pull}]
  }))
  yield* Effect.forEach(missing,({update,j,pull})=>Effect.gen(function*(){
    const evidence=yield* checkHead(env,auth,update.project,pull.head)
    update.pulls[j]={...pull,...evidence}
  }),{concurrency:2,discard:true})
  return out
})
export const historySince=(time=Date.now())=>new Date(time-31*86_400_000).toISOString().slice(0,10)+'T00:00:00Z'
const iso=(seconds:number)=>new Date(seconds*1000).toISOString().slice(0,19)+'Z'
const runPath=(p:Project)=>'/repos/'+encodeURIComponent(p.owner)+'/'+encodeURIComponent(p.name)+'/actions/runs'
const readJobs=Effect.fn('github.jobs')(function*(env:Env,auth:string,path:string,run:Run){
  const url=path+'/'+run.id.slice(4)+'/attempts/'+run.attempt+'/jobs?per_page=100'
  const data=yield* readGitHub(env,'Workflow jobs',url,jobPage,auth).pipe(
    Effect.catchIf(error=>error.status===404&&error.minimum===0,()=>Effect.succeed(null)))
  if(data?.jobs.length)run.jobs=jobSummaries(data.jobs)
})

// A run ID is just a lookup key. Use only the installation API's answer and
// the current attempt's jobs. A deleted run requires authoritative pagination.
export const readRunChanges=Effect.fn('github.runChanges')(function*(env:Env,auth:string,ownerId:number,
  update:ProjectUpdate,previous:ReadonlyMap<string,Run>,ids:readonly number[]){
  const {project}=update
  const path=runPath(project)
  const changes=new Map<string,Run>()
  for(const id of ids){
    const row=yield* readGitHub(env,'Workflow run',path+'/'+id,rawRun,auth)
      .pipe(Effect.catchIf(inaccessible,()=>Effect.succeed(null)))
    if(!row)return null
    if(row.id!==id||!matchesInventory(project,row.repository)||row.repository.owner.id!==ownerId)
      return yield* Effect.fail(new GithubFailure('Project identity',409))
    const run=workflowRun(project,row)
    const prior=previous.get(run.id)
    if(prior&&(prior.attempt>run.attempt||prior.attempt===run.attempt&&Date.parse(prior.updatedAt)>Date.parse(run.updatedAt)))
      return yield* Effect.fail(new GithubFailure('Workflow update delayed'))
    yield* readJobs(env,auth,path,run)
    changes.set(run.id,run)
  }
  for(const old of previous.values())if(old.projectId===project.id&&!changes.has(old.id))changes.set(old.id,old)
  return Array.from(changes.values()).sort(byStart)
})

export const readRuns=Effect.fn('github.history')(function*(env:Env,auth:string,ownerId:number,update:ProjectUpdate,
  previous:ReadonlyMap<string,Run>,since:string,until:number){
  const {project}=update
  const path=runPath(project)
  const out=new Map<string,Run>()
  const windows=[[Date.parse(since)/1000,Math.floor(until/1000)]]
  let requests=0
  while(windows.length){
    const [start,end]=windows.pop()!
    const range=encodeURIComponent(iso(start)+'..'+iso(end))
    const before=out.size
    let total:number|undefined
    for(let page=1;page<=10;page++){
      if(++requests>32)return yield* Effect.fail(new GithubFailure('Workflow page budget'))
      const data=yield* readGitHub(env,'Workflow history',path+'?per_page=100&page='+page+'&created='+range,workflowPage,auth)
      if(data.total_count>1000&&start<end){
        const mid=Math.floor((start+end)/2)
        windows.push([start,mid],[mid+1,end])
        break
      }
      if(total!==undefined&&total!==data.total_count)return yield* Effect.fail(new GithubFailure('Workflow history changed'))
      total=data.total_count
      for(const row of data.workflow_runs){
        if(!matchesInventory(project,row.repository)||row.repository.owner.id!==ownerId)
          return yield* Effect.fail(new GithubFailure('Project identity',409))
        const run=workflowRun(project,row)
        const cached=previous.get(run.id)
        if(cached?.projectId===project.id&&cached.attempt===run.attempt&&cached.updatedAt===run.updatedAt&&
          cached.state===run.state&&!['running','queued','unknown'].includes(run.state)&&cached.jobs)run.jobs=cached.jobs
        out.set(run.id,run)
      }
      if(page*100>=total)break
    }
    if(total!==undefined&&out.size-before!==total)return yield* Effect.fail(new GithubFailure('Incomplete workflow window'))
  }
  const runs=Array.from(out.values()).sort(byStart)
  const heads=new Set(update.pulls.map(p=>p.head))
  const details=runs.filter(r=>!r.jobs).sort((a,b)=>{
    const score=(r:Run)=>Number(heads.has(r.sha))*4+Number(r.state==='failed')*2+Number(r===runs[0])
    return score(b)-score(a)||byStart(a,b)
  }).slice(0,4)
  for(const run of details)yield* readJobs(env,auth,path,run)
  return runs
})

// Publish one coherent group. Never patch the dashboard from a webhook body
// and never discard another project's records on a targeted read.
export function mergeProjects(base:Snapshot,projects:Project[],updates:ProjectUpdate[],now:number):Snapshot{
  const current=new Set(projects.map(p=>p.id))
  const changed=new Map(updates.map(u=>[u.project.id,u]))
  const since=historySince(now)
  const replace=<T extends {projectId:string}>(rows:T[],fresh:(u:ProjectUpdate)=>T[]|undefined)=>
    rows.filter(row=>current.has(row.projectId)&&(!changed.has(row.projectId)||!fresh(changed.get(row.projectId)!)))
      .concat(updates.flatMap(u=>fresh(u)??[]))
  const notices=base.notices.filter(message=>projects.some(p=>!changed.has(p.id)&&message.startsWith(p.name+' shows its latest ')))
  return {version:1,owner:base.owner,since,syncedAt:new Date(Math.max(now,Date.parse(base.syncedAt)+1)).toISOString(),
    projects:projects.map(p=>changed.get(p.id)?.project??p),pulls:replace(base.pulls,u=>u.pulls).sort(recentFirst),
    issues:replace(base.issues,u=>u.issues).sort(recentFirst),
    deployments:replace(base.deployments,u=>u.deployments).sort(recentFirst),
    runs:replace(base.runs,u=>u.runs).filter(r=>Date.parse(r.startedAt)>=Date.parse(since)).sort(byStart),
    notices:[...notices,...updates.flatMap(u=>u.notices)]}
}
