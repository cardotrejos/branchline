import * as S from 'effect/Schema'
import {outcomeOf} from './github.ts'
import type {Project,Run} from './model.ts'

export const label = (s?:string|null) => (s || '').replace(/[\p{Cc}]/gu,' ')
  .replace(/https?:\/\/[^\s]+/gi,raw=>{
    try{
      const url=new URL(raw)
      return url.username||url.password||url.search||url.hash?'[link omitted]':raw
    }catch{return '[link omitted]'}
  })
  .replace(/\b(gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|art_v[0-9]+_[\w-]{16,}|Bearer\s+[\w.~-]{12,})/gi,'[redacted]')
  .trim().slice(0,500)
function seconds(a?:string|null,b?:string|null){
  if(!a||!b)return null
  const elapsed=Date.parse(b)-Date.parse(a)
  return Number.isFinite(elapsed)&&elapsed>=0?Math.round(elapsed/1000):null
}

type CheckContext={name:string;status:string;conclusion:string|null}|{context:string;state:string}
export function failingChecks(checks:readonly CheckContext[]){
  const failed=checks.filter(c=>outcomeOf('name' in c?c.conclusion??c.status:c.state)==='failed')
  return [...new Set(failed.map(c=>label('name' in c?c.name:c.context)).filter(Boolean))]
}

type RepositoryIdentity={id:number;name:string;owner:{login:string}}
// Follow the workflow's repository, never the contributor's head_repository.
// A transfer or a recycled name can redirect an otherwise valid REST path.
export function matchesInventory(p:Project,repo?:RepositoryIdentity){
  return !!repo&&p.source==='github'&&'gh-'+repo.id===p.id&&repo.owner?.login===p.owner&&repo.name===p.name
}

const maybe=S.NullOr(S.String)
const identifier=S.Number.check(S.isInt(),S.isGreaterThan(0),S.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
export const rawRun=S.Struct({
  repository:S.Struct({id:identifier,name:S.String,owner:S.Struct({login:S.String,id:identifier})}),
  id:identifier,workflow_id:identifier,name:maybe,display_title:maybe,head_branch:maybe,head_sha:S.String,
  status:S.String,conclusion:maybe,event:S.String,run_number:S.Number,run_attempt:S.Number,
  created_at:S.String,updated_at:S.String,run_started_at:maybe
})
export const workflowPage=S.Struct({total_count:S.Number,workflow_runs:S.Array(rawRun)})
export function workflowRun(p:Project,x:typeof rawRun.Type):Run{
  return {id:'run-'+x.id,projectId:p.id,source:'github',workflowId:x.workflow_id,number:x.run_number,attempt:x.run_attempt,
    title:label(x.display_title),name:label(x.name)||'Workflow',branch:label(x.head_branch),sha:x.head_sha,
    startedAt:x.created_at,updatedAt:x.updated_at,event:label(x.event),state:outcomeOf(x.conclusion??x.status),
    duration:x.status==='completed'?seconds(x.run_started_at,x.updated_at):null}
}
const rawStep=S.Struct({name:S.String,conclusion:maybe,status:S.String,started_at:S.optional(maybe),completed_at:S.optional(maybe)})
type RawStep=typeof rawStep.Type
const rawJob=S.Struct({...rawStep.fields,steps:S.optional(S.Array(rawStep))})
export const jobPage=S.Struct({jobs:S.Array(rawJob)})
function step(s:RawStep) {
  return {name:label(s.name),duration:seconds(s.started_at,s.completed_at),state:outcomeOf(s.conclusion??s.status)}
}
type RawJob=typeof rawJob.Type
// GitHub exposes recorded starts and completions, not our local readiness
// decisions. Use the first measured job as the relative clock for this attempt.
export function jobSummaries(jobs:readonly RawJob[]){
  const spans=jobs.map(j=>{
    if(!j.started_at||!j.completed_at||j.conclusion==='skipped')return null
    const start=Date.parse(j.started_at),end=Date.parse(j.completed_at)
    return Number.isFinite(start)&&Number.isFinite(end)&&end>=start?{start,end}:null
  })
  const epoch=Math.min(...spans.map(s=>s?.start??Infinity))
  return jobs.map((j,i)=>{
    const span=spans[i]
    const timing=span?{startMs:span.start-epoch,elapsedMs:span.end-span.start}:undefined
    return {...step(j),timing,steps:(j.steps||[]).slice(0,200).map(step)}
  })
}
