import {createHash} from 'node:crypto'
import * as S from 'effect/Schema'
import type {Engine} from '../shared/engine.ts'
import type {Project,Run,Snapshot} from '../shared/model.ts'

const stamp=S.String.check(S.makeFilter(value=>Number.isFinite(Date.parse(value))))
const window=S.Struct({project:S.String,through:stamp,full:stamp})
export const coverage=S.Struct({version:S.Literal(1),snapshot:S.String,windows:S.Array(window)})
export type Coverage=typeof coverage.Type
export type Window=typeof window.Type
const day=86_400_000
const hour=3_600_000
export const identity=(data:Snapshot)=>createHash('sha256').update(JSON.stringify(data)).digest('hex')

// Coverage is scoped to the saved snapshot. A torn write, a previous release's
// cache, a failed read or an expired window must never authorize deferral.
export function planReads(engine:Engine,previous:Snapshot|null,
  cache:Coverage|null,since:string,at:string,force:boolean){
  const now=Date.parse(at)
  const start=Date.parse(since)
  const known=new Map(previous?.projects.map(p=>[p.id,p]))
  const windows=new Map((previous&&cache&&cache.snapshot===identity(previous)?cache.windows:[]).map(w=>[w.project,w]))
  const history=new Map<string,Run[]>()
  for(const run of previous?.runs??[]){
    if(Date.parse(run.startedAt)<start)continue
    if(!history.has(run.projectId))history.set(run.projectId,[])
    history.get(run.projectId)!.push(run)
  }
  const oldest=[...windows.values()].sort((a,b)=>Date.parse(a.full)-Date.parse(b.full)||a.project.localeCompare(b.project))
  const rank=new Map(oldest.map((w,i)=>[w.project,i]))
  function choose(project:Project,open:boolean,rotate:boolean){
    const prior=known.get(project.id)
    const last=history.get(project.id)??[]
    const w=windows.get(project.id)
    const full=w?Date.parse(w.full):0
    const through=w?Date.parse(w.through):0
    const recent=Math.max(start,through-day)
    const changed=!prior||project.updatedAt!==prior.updatedAt||project.head!==prior.head||project.name!==prior.name||
      project.branch!==prior.branch||project.archived!==prior.archived||project.private!==prior.private
    // A rerun keeps its original creation date. Always reconcile the entire
    // window for repositories with history, including unsettled attempts.
    const action=engine.coverage({
      owned:project.source==='github'&&(!previous||project.owner===previous.owner),
      known:!!prior&&!!w,fresh:full<=through&&through<=now&&now-full<hour,
      changed,active:open||now-Date.parse(project.updatedAt)<7*day,
      rotate,incomplete:!w||!!previous&&Date.parse(previous.since)>start,
      force:force||last.length>0
    })
    return {project,last,window:w,action,from:action==='recent'?new Date(recent).toISOString():since}
  }
  return {
    // A window in the oldest eighth stays due if later pages revoke other
    // projects. No unseen open work can turn a required full read into less.
    early(page:readonly Project[],total:number){
      const limit=Math.ceil(total/8)
      return page.map(p=>choose(p,false,(rank.get(p.id)??Infinity)<limit))
        .filter(r=>r.action==='full').sort((a,b)=>b.last.length-a.last.length)
    },
    complete(projects:readonly Project[],open:ReadonlySet<string>){
      const current=new Set(projects.map(p=>p.id))
      const due=new Set(oldest.filter(w=>current.has(w.project)).slice(0,Math.ceil(projects.length/8)).map(w=>w.project))
      return projects.map(p=>choose(p,open.has(p.id),due.has(p.id)))
    }
  }
}

export class RateLimit extends Error {
  constructor(readonly until:number){
    super('GitHub paused requests. Retry after '+new Date(until).toISOString()+'. The previous snapshot is still available.')
  }
}
export function limitedUntil(headers:string,message:string,now:number){
  const retry=Number(/^retry-after:\s*(\d+)/im.exec(headers)?.[1]??0)
  const empty=/^x-ratelimit-remaining:\s*0\s*$/im.test(headers)
  const reset=empty?Number(/^x-ratelimit-reset:\s*(\d+)/im.exec(headers)?.[1]??0)*1000:0
  if(!retry&&!empty&&!/rate limit|HTTP\S*\s+429|too many requests/i.test(message+' '+headers.slice(0,40)))return null
  return Math.max(reset,now+(retry?retry*1000:reset>now?0:60_000))
}
