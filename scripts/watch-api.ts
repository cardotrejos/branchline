import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import * as Redacted from 'effect/Redacted'
import {outcomeOf} from '../shared/github.ts'
import type {Engine,WatchGoal} from '../shared/engine.ts'
import {io,required} from './runtime.ts'

export type Target={repo:string;number:number}
export type Transport=(url:string,init:RequestInit)=>Effect.Effect<Response,Error>
const transport:Transport=(url,init)=>io(signal=>fetch(url,{...init,signal}))
const origin='https://api.github.com'
const id=S.Number.check(S.isInt(),S.isGreaterThan(0))
const user=S.Struct({login:S.String,id,type:S.Literal('User')})
const repository=S.Struct({id,full_name:S.String,owner:user})
const sha=S.String.check(S.isPattern(/^[a-f0-9]{40}$/))
const pull=S.Struct({id,number:id,state:S.Literals(['open','closed']),merged:S.Boolean,draft:S.Boolean,
  mergeable:S.NullOr(S.Boolean),head:S.Struct({sha}),base:S.Struct({repo:repository})})
const reviews=S.Array(S.Struct({id,commit_id:S.NullOr(sha),state:S.String,submitted_at:S.optional(S.NullOr(S.String))}))
const total=S.Number.check(S.isInt(),S.isGreaterThanOrEqualTo(0))
const checks=S.Struct({total_count:total,check_runs:S.Array(S.Struct({id,head_sha:sha,status:S.String,conclusion:S.NullOr(S.String)}))})
const statuses=S.Struct({total_count:total,sha,repository,statuses:S.Array(S.Struct({id,state:S.String}))})

export class GitHubError extends Error{
  readonly status:number
  readonly delay:number
  constructor(status:number,delay=0){
    super(status===401?'GitHub authentication expired. Sign in again.':
      status===403?'GitHub denied access. Check personal token permissions and API limits.':
      status===404?'GitHub resource not found. Check the repository, PR and read access.':
      status?'GitHub request failed (HTTP '+status+').':'GitHub did not respond.')
    this.status=status
    this.delay=delay
  }
}

const dispose=(res:Response)=>res.body?io(()=>res.body!.cancel()).pipe(Effect.ignore):Effect.void
export const githubClient=(token:Redacted.Redacted<string>,engine:Engine,send:Transport=transport)=>{
  const request=Effect.fn('watch.request')(function*(path:string,method='GET',data?:object,stream=false){
    const response=yield* send(origin+path,{method,redirect:'error',
      headers:{Authorization:'Bearer '+Redacted.value(token),'User-Agent':'Branchline-Watch',
        'X-GitHub-Api-Version':'2026-03-10',Accept:stream?'text/event-stream':'application/vnd.github+json',
        'Content-Type':'application/json'},body:data?JSON.stringify(data):undefined}).pipe(
      Effect.timeout('15 seconds'),Effect.mapError(()=>new GitHubError(0)))
    if(response.ok)return response
    const retry=Number(response.headers.get('retry-after'))
    const reset=response.headers.get('x-ratelimit-remaining')==='0'?Number(response.headers.get('x-ratelimit-reset'))-Date.now()/1000:0
    const delay=Math.ceil(Math.max(reset||0,retry||0,response.status===429?60:0))
    yield* dispose(response)
    return yield* Effect.fail(new GitHubError(response.status,delay))
  })
  function read<A,I>(path:string,schema:S.Codec<A,I>,data?:object){
    return Effect.gen(function*(){
      for(let attempt=0;;attempt++){
        const response=yield* request(path,data?'POST':'GET',data).pipe(Effect.catch(e=>Effect.succeed(e)))
        if(response instanceof GitHubError){
          if(data||(!response.delay&&response.status>0&&response.status<500))return yield* Effect.fail(response)
          const delay=engine.githubRetry(attempt,response.delay)
          if(!delay)return yield* Effect.fail(response)
          yield* Effect.sleep(delay*1000)
          continue
        }
        const raw=yield* io(()=>response.json()).pipe(Effect.timeout('15 seconds'),
          Effect.mapError(()=>Error('Could not read the GitHub response.')),Effect.onError(()=>dispose(response)))
        const value=yield* S.decodeUnknownEffect(schema)(raw).pipe(Effect.mapError(()=>Error('Unexpected GitHub response format.')))
        return {value,status:response.status}
      }
    })
  }
  const remove=(path:string)=>request(path,'DELETE').pipe(Effect.flatMap(dispose))
  const open=(path:string)=>request(path,'GET',undefined,true)
  return {read,open,remove,engine}
}
export type GitHub=ReturnType<typeof githubClient>

export const identify=Effect.fn('watch.identify')(function*(api:GitHub,target:Target){
  const {value:owner}=yield* api.read('/user',user)
  yield* required(owner.login.toLowerCase()===target.repo.split('/')[0].toLowerCase(),
    'Watch only supports repositories owned by the signed-in personal GitHub account.')
  return owner.id
})

const listReviews=Effect.fn('watch.reviews')(function*(api:GitHub,path:string){
  const submitted:Array<{id:number;state:string;commit:string|null}>=[]
  for(let page=1;page<=10;page++){
    const {value:rows}=yield* api.read(path+'/reviews?per_page=100&page='+page,reviews)
    for(const r of rows)if(r.submitted_at&&r.state!=='PENDING')submitted.push({id:r.id,state:r.state,commit:r.commit_id})
    if(rows.length<100)return submitted
  }
  return yield* Effect.fail(Error('Too many reviews to establish a reliable baseline.'))
})

const listChecks=Effect.fn('watch.checks')(function*(api:GitHub,path:string,head:string,repo:number){
  const rows:Array<{id:number;kind:string;state:string}>=[]
  for(const kind of ['check-runs','status']){
    for(let page=1;;page++){
      yield* required(page<=10,'Too many checks to confirm completion.')
      const suffix='per_page=100&page='+page
      if(kind==='check-runs'){
        const {value:r}=yield* api.read(path+'/check-runs?filter=latest&'+suffix,checks)
        yield* required(r.check_runs.every(c=>c.head_sha===head),'Check head mismatch.')
        for(const c of r.check_runs)rows.push({id:c.id,kind,state:c.conclusion??c.status})
        if((page-1)*100+r.check_runs.length>=r.total_count)break
        yield* required(r.check_runs.length===100,'Incomplete GitHub check runs.')
      }else{
        const {value:r}=yield* api.read(path+'/status?'+suffix,statuses)
        yield* required(r.sha===head&&r.repository.id===repo,'Commit status identity mismatch.')
        for(const c of r.statuses)rows.push({id:c.id,kind,state:c.state})
        if((page-1)*100+r.statuses.length>=r.total_count)break
        yield* required(r.statuses.length===100,'Incomplete GitHub commit statuses.')
      }
    }
  }
  const states=rows.map(r=>outcomeOf(r.state))
  return {rows:rows.sort((a,b)=>a.id-b.id),result:api.engine.githubChecks(states),
    pending:states.filter(s=>s==='running'||s==='queued'||s==='unknown').length}
})

const readPull=Effect.fn('watch.readPull')(function*(api:GitHub,target:Target,owner:number){
  const root='/repos/'+target.repo,path=root+'/pulls/'+target.number
  const {value:pr}=yield* api.read(path,pull)
  const repo=pr.base.repo
  yield* required(repo.owner.id===owner&&repo.full_name.toLowerCase()===target.repo.toLowerCase()&&pr.number===target.number,
    'The pull request does not belong to this account and repository.')
  return {root,path,id:pr.id,repo:repo.id,head:pr.head.sha,state:pr.merged?'merged':pr.state,
    draft:pr.draft,conflict:pr.mergeable===false}
})
export const snapshot=Effect.fn('watch.snapshot')(function*(api:GitHub,target:Target,owner:number,goal:WatchGoal){
  let pr=yield* readPull(api,target,owner)
  for(;;){
    const {root,path,head,repo}=pr
    const review=goal==='checks'||goal==='merged'?[]:yield* listReviews(api,path)
    const ci=goal==='change'||goal==='checks'?yield* listChecks(api,root+'/commits/'+head,head,repo):null
    // A force-push during a REST read must not satisfy a wait on an old head.
    if((goal==='checks'&&ci?.rows.length&&!ci.pending)||goal==='approval'){
      const latest=yield* readPull(api,target,owner)
      yield* required(latest.id===pr.id&&latest.repo===repo,'Pull request identity changed.')
      pr=latest
      if(pr.head!==head)continue
    }
    return {...pr,review,ci}
  }
})
export type Snapshot=Effect.Success<ReturnType<typeof snapshot>>
