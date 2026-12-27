import * as S from 'effect/Schema'

export const strict={onExcessProperty:'error'} as const
const array=<A extends S.Top>(item:A)=>S.mutable(S.Array(item))
const list=<A extends S.Top>(item:A,max:number)=>array(item).check(S.isMaxLength(max))
const label=S.String.check(S.isMaxLength(512))
const id=S.String.check(S.isPattern(/^[a-zA-Z0-9-]{1,100}$/))
const sha=S.String.check(S.isPattern(/^[0-9a-f]{40}$/))
const number=S.Number.check(S.isInt(),S.isGreaterThanOrEqualTo(0),S.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
const actor=S.NullOr(label)
// Require an ISO instant, including its timezone. Date.parse alone normalizes
// invalid calendar dates such as February 30.
const date=S.String.check(S.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/),
  S.makeFilter(value=>Number.isFinite(Date.parse(value))&&
    new Date(value.slice(0,10)+'T00:00:00Z').toISOString().slice(0,10)===value.slice(0,10)&&value.slice(11,13)<'24'))

export const outcome=S.Literals(['passed','failed','running','queued','canceled','skipped','unknown'])
export type Outcome=typeof outcome.Type

export const project=S.Struct({
  id,name:label,owner:label,repositoryId:S.optional(id),source:S.Literals(['github','artifacts','local']),
  language:S.NullOr(label),branch:label,private:S.Boolean,fork:S.Boolean,
  archived:S.Boolean,updatedAt:date,head:S.NullOr(sha)
})
export const item=S.Struct({
  id,projectId:id,title:label,number,author:actor,updatedAt:S.mutableKey(date),createdAt:date,
  labels:list(label,20),comments:S.mutableKey(number)
})
export const pull=S.Struct({
  ...item.fields,branch:label,base:label,head:sha,baseSha:S.optional(sha),
  prior:S.optional(S.Struct({base:label,baseSha:S.optional(sha),branch:label,head:sha})),
  draft:S.Boolean,checks:S.mutableKey(outcome),
  review:S.Literals(['approved','changes','requested','none']),additions:number,deletions:number,
  files:number,conflicted:S.Boolean,failedChecks:S.optional(list(label,50))
})
const timed=S.Struct({name:label,state:outcome,duration:S.NullOr(number)})
const interval=S.Struct({startMs:number,elapsedMs:number,readyMs:S.optional(number),needs:S.optional(list(label,6))})
export const suites=['test:integration','test:e2e','test:github'] as const
const suiteMs=number.check(S.isLessThanOrEqualTo(900_000))
export const browserProjects=['dashboard','project-ci','pipeline','sign-in','install','github'] as const
const slice={state:S.Literals(['passed','failed']),startMs:suiteMs,elapsedMs:suiteMs,readyMs:suiteMs}
const shard=S.Struct({...slice,projects:S.Array(S.Literals(browserProjects)).check(S.isMinLength(1),S.isMaxLength(browserProjects.length)),tests:number})
const suiteTiming=S.Struct({name:S.Literals(suites),...slice,shards:S.optional(S.Array(shard).check(S.isMaxLength(3)))})
  .check(S.makeFilter(t=>{
    if(t.readyMs>t.startMs)return false
    if(!t.shards)return true
    const projects=t.shards.flatMap(s=>s.projects)
    // Stored runs can predate the installer. A new report must include it.
    const legacy=projects.length===browserProjects.length-1&&!projects.includes('install')
    return t.name==='test:e2e'&&(legacy||projects.length===browserProjects.length)&&new Set(projects).size===projects.length&&
      t.shards.every(s=>s.readyMs<=s.startMs&&s.startMs>=t.startMs&&s.startMs+s.elapsedMs<=t.startMs+t.elapsedMs&&
        (t.state==='failed'||s.state==='passed'&&s.tests>0))
  }))
const suiteList=list(suiteTiming,3).check(S.makeFilter(rows=>
  rows.length===3&&rows.every((s,i)=>s.name===suites[i])))
const trialTiming=S.Struct({wallMs:suiteMs,processMs:number})
export const previewTrial=S.Struct({baseline:trialTiming,balanced:trialTiming,
  tests:number.check(S.isGreaterThan(0)),inventory:S.String.check(S.isPattern(/^[0-9a-f]{64}$/))})
const previewFields={suites:suiteList,trial:S.optional(previewTrial)}
export const previewReport=S.Struct({version:S.Literal(1),epoch:number,...previewFields}).check(S.makeFilter(r=>
  r.suites.every(s=>!s.shards||s.shards.some(shard=>shard.projects.includes('install')))&&
  (!r.trial||r.suites.every(s=>s.state==='passed')&&r.suites[1].shards?.reduce((sum,s)=>sum+s.tests,0)===r.trial.tests)))
export type PreviewReport=typeof previewReport.Type
const digest=S.String.check(S.isPattern(/^[0-9a-f]{64}$/))
export const reuseResult=S.Literals(['restored','unavailable','inputs changed','expired','invalid'])
export const restoreEvidence=S.Struct({result:reuseResult,producer:S.optional(id),attempt:S.optional(number),
  artifact:S.optional(digest),bytes:number,validationMs:number})
export const manifestCheck=S.Literals(['fresh','shadow match','shadow mismatch','verified hit','changed','incomplete'])
export const jobSchema=S.Struct({
  input:S.optional(S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{43}$/))),prediction:S.optional(manifestCheck),
  validationMs:S.optional(number),
  preview:S.optional(S.Struct({offsetMs:S.NullOr(suiteMs),...previewFields})),
  producer:S.optional(id),
  ...timed.fields,timing:S.optional(interval),steps:list(timed,200),detail:S.optional(label),reused:S.optional(S.Boolean)
})
export const reviewState=S.Literals(['waiting','approved','rejected','expired','superseded','consumed'])
export const releaseReview=S.Struct({
  id,state:reviewState,artifact:digest,producer:id,policy:digest,studio:id,previous:S.NullOr(id),target:id,
  mode:S.Literals(['worker','static']),bytes:number,files:number,createdAt:date,expiresAt:date,
  priorArtifact:S.optional(digest),actor:S.optional(label),decidedAt:S.optional(date)
})
export type ReleaseReview=typeof releaseReview.Type
export const releaseIntent=S.Struct({state:S.Literals(['reserved','reconciling','unknown','verified']),
  previous:S.NullOr(id),policy:S.optional(digest),at:date,reads:number,version:S.optional(id)})
export const runSchema=S.Struct({
  ...timed.fields,id,projectId:id,number:S.mutableKey(number),title:label,event:label,branch:label,sha,attempt:number,
  startedAt:date,updatedAt:date,queuedAt:S.optional(date),checksOnly:S.optional(S.Boolean),comparePreview:S.optional(S.Literal(true)),jobs:S.mutableKey(S.optional(list(jobSchema,200))),
  restore:S.optional(restoreEvidence),review:S.optional(releaseReview),intent:S.optional(releaseIntent),leaseAt:S.optional(date),runtime:S.optional(digest),
  source:S.Literals(['github','local','artifacts','branchline']),retryOf:S.optional(id),fingerprint:S.optional(label),
  runner:S.optional(S.Literal('cloudflare')),executor:S.optional(S.Literal('effect')),workflowId:S.optional(number),artifact:S.optional(S.String.check(S.isPattern(/^[0-9a-f]{64}$/)))
})
export const deployment=S.Struct({
  id,projectId:id,environment:label,state:outcome,sha:S.NullOr(sha),
  branch:label,createdAt:date,updatedAt:date,actor,
  url:S.optional(S.String.check(S.isPattern(/^https:\/\/bl-gh-[1-9]\d{0,15}\.[a-z0-9-]+\.workers\.dev$/))),
  runId:S.optional(id),snapshot:S.optional(S.Boolean),deployer:S.optional(S.Literal('alchemy'))
})
export const snapshotHeader=S.Struct({
  version:S.Literal(1),owner:S.String.check(S.isPattern(/^[\w.-]{1,100}$/)),syncedAt:date,since:date
})
export const snapshotLimits={projects:2000,pulls:5000,issues:5000,runs:25000,deployments:10000,notices:3000} as const
export const snapshotSchema=S.Struct({
  ...snapshotHeader.fields,projects:list(project,snapshotLimits.projects),pulls:list(pull,snapshotLimits.pulls),
  issues:list(item,snapshotLimits.issues),runs:list(runSchema,snapshotLimits.runs),
  deployments:list(deployment,snapshotLimits.deployments),notices:list(label,snapshotLimits.notices)
})
const body=S.String.check(S.isMaxLength(8000))
export const nativeThread=S.Struct({
  id,projectId:id,kind:S.Literals(['issue','pull']),body,open:S.mutableKey(S.Boolean),
  head:S.NullOr(sha),base:S.NullOr(sha),comments:array(S.Struct({text:body,at:date}))
})

// Deliberately enumerate portable state. Authentication tables, code, provider
// access tokens, and live connection state never enter this format.
export const archiveSchema=S.Struct({
  format:S.Literal('branchline-studio-v1'),savedAt:date,imported:S.NullOr(snapshotSchema),
  projects:array(project),runs:list(runSchema,200),releases:S.optional(list(deployment,200)),
  threads:array(nativeThread),pulls:array(pull),issues:array(item),
  pins:S.NullOr(list(id,12)),sequence:number
})
export const decodeRun=S.decodeUnknownSync(runSchema,strict)
export const decodeSnapshot=S.decodeUnknownSync(snapshotSchema,strict)
export type Archive=typeof archiveSchema.Type
export type Project=typeof project.Type
export type Pull=typeof pull.Type
export type Issue=typeof item.Type
export type Job=typeof jobSchema.Type
export type Run=typeof runSchema.Type
export type Deployment=typeof deployment.Type
export type Snapshot=typeof snapshotSchema.Type
export type NativeThread=typeof nativeThread.Type
export type Dashboard = Snapshot & {
  pins: string[]
  local: boolean
  gitEnabled: boolean
  personal?: boolean
  threads: NativeThread[]
  closedIssues: Issue[]
  closedPulls: Pull[]
  decisions: Record<string, string>
  lastImport: string | null
  rates: Record<string, number | null>
  projectRates: Record<string,Record<string, number | null>>
  sync: { connected: boolean; requested: string | null; error: boolean }
  passkeys: number
}
export type Directory = {
  remote: string
  branches: {name: string; hash: string}[]
  files: {path: string; kind: string; size?: number}[]
  commits: {hash: string; title: string; author: string; at: string}[]
  truncated: boolean
}
export type Change={path:string;state:'Added'|'Deleted'|'Modified';oldMode:string|null;newMode:string|null}
export type Comparison={changes:Change[];moved:boolean}
export type Detail =
  | {type: "project"; entry: Project}
  | {type: "pull"; entry: Pull}
  | {type: "run"; entry: Run}
  | {type: "issue"; entry: Issue}
  | {type: "deployment"; entry: Deployment}
export const recentFirst = <T extends {updatedAt: string}>(a:T, b:T) => b.updatedAt.localeCompare(a.updatedAt)
export const byStart = (a: Run,b: Run) => b.startedAt.localeCompare(a.startedAt)

export function checkWorkspace(data: Snapshot) {
  const projectIds = new Set(data.projects.map(p => p.id))
  if(projectIds.size !== data.projects.length) throw Error("Duplicate project")
  for (const list of [data.runs, data.pulls, data.issues, data.deployments]) {
    const ids = new Set<string>()
    for (const row of list) {
      if(!projectIds.has(row.projectId) || ids.has(row.id)) throw Error("Unexpected project or duplicate entry")
      ids.add(row.id)
    }
  }
  return data
}

export function checkGithub(data: Snapshot) {
  checkWorkspace(data)
  if(data.projects.some(p=>p.owner!==data.owner||p.source!=="github"||!/^gh-\d+$/.test(p.id)) ||
    data.runs.some(r=>r.source!=="github"||!!r.runner)||data.deployments.some(d=>!!d.deployer||!!d.url)) throw Error("Expected owned GitHub metadata")
  return data
}

export function checkArchive(raw: unknown) {
  const data=S.decodeUnknownSync(archiveSchema,strict)(raw)
  const imported=data.imported && checkGithub(data.imported)
  const repos=new Set(data.projects.filter(p=>p.source==="artifacts"&&p.private&&p.id.startsWith("cf-")).map(p=>p.id))
  const local=data.projects.filter(p=>p.private&&p.id==="local-branchline"&&(p.source==="local"||
    (p.source==="artifacts"&&p.name==="branchline"&&p.branch==="main"&&!!p.repositoryId&&!p.fork)))
  if(local.length>1||local.length+repos.size!==data.projects.length) throw Error("Unexpected repository")
  if(local[0]?.source==="artifacts"){
    if(repos.has('cf-'+local[0].repositoryId))throw Error("Duplicate production repository")
    repos.add(local[0].id)
  }
  const known=new Set([...repos,...local.map(p=>p.id),...(imported?.projects.map(p=>p.id)??[])])
  if(data.pins && (data.pins.some(p=>!known.has(p))||new Set(data.pins).size!==data.pins.length)) throw Error("Invalid pins")
  const runs=new Set(imported?.runs.map(r=>r.id))
  for(const r of data.runs) {
    if(runs.has(r.id)||r.source==="github"||!known.has(r.projectId) ||
       (r.source==="branchline"&&(!r.projectId.startsWith("gh-")||!r.id.startsWith("cloud-")||
         r.number>data.sequence||r.runner!=="cloudflare"||r.executor!=="effect"))||
       (r.source==="artifacts" && (!repos.has(r.projectId)||r.number>data.sequence))) throw Error("Invalid run")
    runs.add(r.id)
  }
  const releases=new Set<string>()
  for(const d of data.releases??[]){
    const studio=local.length&&d.projectId==="local-branchline"&&!d.url
    const managed=known.has(d.projectId)&&d.projectId.startsWith("gh-")&&d.deployer==="alchemy"&&
      d.url?.startsWith("https://bl-"+d.projectId+".")&&d.runId?.startsWith("cloud-")
    if((!studio&&!managed)||!d.id.startsWith("worker-")||!d.runId||releases.has(d.id)) throw Error("Invalid release")
    releases.add(d.id)
  }
  const issues=new Map(data.issues.map(i=>[i.id,i]))
  const pulls=new Map(data.pulls.map(p=>[p.id,p]))
  const seen=new Set<string>()
  if(data.issues.length+data.pulls.length!==data.threads.length) throw Error("Missing discussion")
  for(const t of data.threads) {
    const pull=t.kind==="pull"?pulls.get(t.id):undefined
    const entry=t.kind==="pull"?pull:issues.get(t.id)
    if(!entry||!repos.has(t.projectId)||entry.projectId!==t.projectId||seen.has(t.id)||
      entry.comments!==t.comments.length||(pull?(t.head!==pull.head||!t.base):!!(t.head||t.base))) throw Error("Invalid discussion")
    seen.add(t.id)
  }
  return data
}

export function emptySnapshot(owner: string): Snapshot {
  const now = new Date().toISOString()
  return {version: 1, owner, syncedAt: now, since: now, projects: [], runs: [], pulls: [], issues: [], deployments: [], notices: []}
}
