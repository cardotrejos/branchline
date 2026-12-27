import * as S from 'effect/Schema'
import {workflows} from './engine.ts'
import {jobSchema,previewReport,strict,type Run,type Project,type Job} from './model.ts'

// Keep the existing workspace identity and every link to a pre-cloud release.
export const selfId='local-branchline'
export const repository='branchline'
export const production='main'
export const isSelf=(project:Project)=>project.id===selfId&&project.source==='artifacts'&&!!project.repositoryId
export const commands=[
  ['npm','run','blood'],['npm','run','check'],['npm','test'],['npm','run','build'],['npm','run','preview:check'],[]
]
export const stages=['Checkout','Install dependencies',...workflows.verify,'Deploy with Alchemy','Verify production'] as const
export const pipelineName='Build, test and deploy'
export const cloudId=S.String.check(S.isPattern(/^cloud-[0-9a-f-]{36}$/))
export const gitSha=S.String.check(S.isPattern(/^[a-f0-9]{40}$/))
export const sha256=S.String.check(S.isPattern(/^[a-f0-9]{64}$/))
export const repositoryId=S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{8,80}$/))
export const versionId=S.String.check(S.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/))
// A single exact branch can opt in to checks. Patterns, tag references,
// remote names and git command-line options are never accepted.
export const branchRef=S.String.check(S.isMaxLength(180),
  S.isPattern(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)*$/),
  S.makeFilter(ref=>!ref.includes('..')&&!ref.startsWith('refs/')&&ref!=='HEAD'&&
    !ref.split('/').some(s=>s.endsWith('.')||s.endsWith('.lock'))))
export const checkBranch=branchRef.check(S.makeFilter(value=>value!==production))
export const branchRequest=S.Struct({branch:checkBranch,sha:gitSha,comparePreview:S.optional(S.Literal(true))})
export const branchAck=S.Struct({...branchRequest.fields,id:cloudId,number:S.Int,attempt:S.Int})
export const source=S.Struct({id:repositoryId,sha:gitSha})
export type Source=typeof source.Type
export const ticket=S.Struct({id:cloudId,sha:gitSha,branch:S.optional(checkBranch),comparePreview:S.optional(S.Literal(true))})
  .check(S.makeFilter(t=>!t.comparePreview||!!t.branch))
export type Ticket=typeof ticket.Type

// The only control channel is an account-internal Durable Object binding.
// CI messages carry no bearer tokens, deployment keys or GitHub credentials.
export const pipelineMessage=S.Union([
  S.Struct({kind:S.Literal('claim'),source,policy:S.optional(sha256)}),
  S.Struct({kind:S.Literal('claimChecks'),policy:S.optional(sha256)}),
  S.Struct({kind:S.Literal('finishChecks'),id:cloudId,sha:gitSha}),
  S.Struct({kind:S.Literal('step'),id:cloudId,job:jobSchema}),
  S.Struct({kind:S.Literal('promote'),id:cloudId,source,artifact:sha256}),
  S.Struct({kind:S.Literal('receipt'),id:cloudId,version:versionId}),
  S.Struct({kind:S.Literal('stop'),id:cloudId,reason:S.String.check(S.isMaxLength(500))})
])
export type PipelineMessage=typeof pipelineMessage.Type
export type ResponseForCI={status:'idle'|'ok'|'superseded'|'waiting'|'recorded'|'rejected'|'claimed';ticket?:Ticket}

// Only validated timing data from the runner's final report can enter a
// profile. Console output never grants a passing result.
export function readPreview(log:string){
  const prefix='BRANCHLINE_PREVIEW_V1='
  const match=log.split(/\r?\n/).findLast(line=>line.startsWith(prefix))
  if(!match||match.length>2048)return undefined
  try{return S.decodeUnknownSync(previewReport,strict)(JSON.parse(match.slice(prefix.length)))}
  catch{return undefined}
}

export function queuedJobs():Job[]{
  return stages.map(name=>({name,state:'queued',duration:null,steps:[]}))
}
export function checkedMask(run:Run,checks=false){
  const jobs=run.jobs??[],expected=checks?stages.slice(0,8):stages
  if(jobs.length!==expected.length||expected.some((name,i)=>jobs[i].name!==name)||
    jobs[0].state!=='passed'||jobs[1].state!=='passed'||jobs[0].reused||jobs[1].reused)return 0
  return workflows.verify.reduce((mask,_,i)=>jobs[i+2].state==='passed'&&!jobs[i+2].reused?mask|(1<<i):mask,0)
}
export const releaseMarker=(run:Ticket)=>run.id+':'+run.sha

// A fixed file envelope keeps scripts, provider state and metadata out of the
// deploy workspace. Only the two prebundled Worker modules can be promoted.
const assetPath=S.String.check(S.isMaxLength(240),S.isPattern(
  /^(?:\.output\/worker\/(?:index\.js|engine\.wasm)|dist\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+)$/))
export const payload=S.Struct({
  artifact:sha256,
  files:S.Array(S.Struct({path:assetPath,body:S.String.check(S.isMaxLength(6_000_000),S.isPattern(/^[A-Za-z0-9+/]*={0,2}$/))}))
    .check(S.isMinLength(3),S.isMaxLength(128))
})
export type Payload=typeof payload.Type
export const deploymentReceipt=S.Struct({artifact:sha256,version:versionId})
