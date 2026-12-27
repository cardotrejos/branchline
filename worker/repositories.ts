import * as Effect from 'effect/Effect'
import type {Directory, Project, Run, Job} from '../shared/model'
import {executePlan} from '../shared/engine'
import type {Engine} from '../shared/engine'
import {check, digest, Problem, openRepo, rpc} from './common'

export function toProject(info: ArtifactsRepoInfo,head:string|null):Project{
  return {id:'cf-'+info.id,owner:'cloudflare',source:'artifacts',name:info.name,branch:info.defaultBranch,
    private:true,language:null,archived:false,fork:!!info.source,updatedAt:info.lastPushAt||info.updatedAt,head}
}
export const newProject=Effect.fn('repo.create')(function*(binding:Artifacts,name:string) {
  check(/^[a-z0-9][a-z0-9-]{1,50}[a-z0-9]$/.test(name),400,'Use 3–52 lowercase letters, digits or internal hyphens.')
  const created=yield* rpc(()=>binding.create(name,{setDefaultBranch:'main'}))
  const repo=yield* openRepo(binding,name)
  // The UI always asks for a fresh, scoped credential. Never store the initial token.
  yield* rpc(()=>repo.revokeToken(created.token))
  return toProject(yield* rpc(()=>repo.info()),null)
},Effect.scoped)

export const readProject=Effect.fn('repo.read')(function*(repo:ArtifactsRepo,ref?:string,path='') {
  const [info,listing]=yield* Effect.all([
    rpc(()=>repo.info()),rpc(()=>repo.listRefs({prefix:'refs/heads/'}))
  ],{concurrency:2})
  const branches=listing.refs.map(r=>({name:r.shortName,hash:r.hash}))
  const target=ref?branches.find(b=>b.name===ref)?.hash:listing.head?.hash
  if(ref && !target) throw new Problem(409,'Branch has changed. Refresh the project.')
  const directory:Directory={remote:info.remote,branches,files:[],commits:[],truncated:!!listing.cursor}
  if(target){
    const tree=yield* rpc(()=>repo.readTree({ref:target,path,limit:250}))
    check(tree,404,'Directory is unavailable.')
    directory.truncated ||= tree.truncated || !!tree.incomplete
    directory.files=tree.entries.map(t=>({path:t.path,kind:t.type,size:t.size})).sort((a,b)=>
      Number(b.kind==='tree')-Number(a.kind==='tree')||a.path.localeCompare(b.path))
    const history=yield* rpc(()=>repo.log({ref:target,limit:20}))
    directory.commits=history.map(c=>({hash:c.hash,title:c.message.split('\n')[0].slice(0,300),author:c.author.name,
      at:new Date(c.committedAt*1000).toISOString()}))
  }
  return {project:toProject(info,listing.head?.hash??null),directory}
})

const POLICY_VERSION='files-v2'
type Receipts={scope:string;history:readonly Run[];disabled:boolean}
export const checkTree=Effect.fn('repo.checkTree')(function*(engine:Engine,repo:ArtifactsRepo,project:Project,branch:string,retry?:Run,receipts?:Receipts){
  const refs=yield* rpc(()=>repo.listRefs({prefix:'refs/heads/'+branch}))
  const sha=refs.refs.find(r=>r.shortName===branch)?.hash
  check(sha,409,'Push a commit to the branch before running checks.')
  const fingerprint=yield* digest(JSON.stringify([project.id,branch,sha,POLICY_VERSION,receipts?.scope]))
  if(retry) check(retry.projectId===project.id && retry.source==='artifacts' && retry.fingerprint===fingerprint,409,
    'The branch or workflow changed. Start a fresh run.')
  const startedAt=new Date().toISOString()
  const snapshot=yield* rpc(()=>repo.readTree({ref:sha,recursive:true,limit:1000}))
  const files=snapshot?.entries.filter(f=>f.type!=='tree')??[]
  const complete=!!snapshot && !snapshot.incomplete && !snapshot.truncated && files.length>0
  const byPath=new Map(files.map(f=>[f.path,f]))
  const manifest=byPath.get('package.json')
  // Only this deterministic, nonprivileged operation can reuse evidence
  // across commits. Its sole file is an immutable blob in this exact ref.
  const observedAt=Date.now()
  const eligible=!!receipts&&!retry&&complete&&manifest?.type==='blob'&&!!project.private&&!project.fork&&
    !project.archived&&project.source==='artifacts'&&project.id.startsWith('cf-')&&
    /^[a-f0-9]{40}$/.test(manifest.hash)&&(manifest.size??Infinity)<=262144
  const input=eligible?yield* digest(JSON.stringify([POLICY_VERSION,receipts!.scope,project.id,project.owner,
    branch,manifest!.path,manifest!.type,manifest!.mode,manifest!.size,manifest!.hash,engine.dependencies('repository',2)])):undefined
  const history=receipts?.history.filter(r=>r.projectId===project.id&&r.branch===branch&&r.source==='artifacts'&&
    r.name==='Repository checks'&&r.state==='passed'&&r.executor==='effect'&&!r.runner&&r.sha!==sha&&!r.retryOf)??[]
  const same=input?history.filter(r=>r.jobs?.[2]?.input===input):[]
  const producer=same.find(r=>r.jobs?.[2]?.state==='passed'&&!r.jobs[2].reused)
  const observed=new Set(same.filter(r=>r.jobs?.[2]?.prediction==='shadow match'&&!r.jobs[2].reused).map(r=>r.sha))
  const priorHits=same.findIndex(r=>!r.jobs?.[2]?.reused)
  const action=engine.manifestReuse(eligible,!!producer,!!receipts?.disabled||same.some(r=>r.jobs?.[2]?.prediction==='shadow mismatch'),
    observed.size,Math.max(0,priorHits))
  const validationMs=Math.max(0,Date.now()-observedAt)
  const problems=[
    '',
    'Snapshot incomplete. Checks require 1–1,000 entries in the tree.',
    'Tracked dependencies, environment files or blobs over 10 MiB found.',
    'Root package.json is invalid or larger than 256 KiB.',
    'A Node project needs a root lockfile.',
    'Add a nonempty README at the root of the project.'
  ]
  const positives=[
    'Pinned '+sha.slice(0,12)+' · '+files.length+' files.',
    'No oversized blobs, .env or node_modules entries.',
    manifest?'Valid package.json.':'No Node manifest. No parsing required.',
    manifest?'Root lockfile found.':'No Node dependencies required.',
    'Root README found.',
    'All required repository checks passed.'
  ]
  // Calculate facts shared by every job once per pinned tree. Manifest I/O
  // still belongs to its own job so a selective retry can skip it entirely.
  let shared=Number(complete)
  if(files.some(f=>/(^|\/)(\.env|node_modules)(\/|$)/.test(f.path)||(f.size??0)>10*1024*1024))shared|=2
  if(manifest)shared|=8
  if(['package-lock.json','yarn.lock','pnpm-lock.yaml','bun.lockb','bun.lock','npm-shrinkwrap.json'].some(p=>(byPath.get(p)?.size??0)>0))shared|=16
  if(files.some(f=>/^readme(?:\.[\w-]+)?$/i.test(f.path)&&f.type!=='symlink'&&(f.size??0)>0))shared|=32
  const jobs=yield* executePlan(engine,'repository',index=>Effect.gen(function*(){
    let facts=shared
    if(index===2&&action==='reuse'&&producer)return {ok:true,detail:positives[2]}
    if(index===2&&manifest){
      const valid=yield* Effect.gen(function*(){
        if((manifest.size??Infinity)>262144||manifest.type==='symlink')return false
        const file=yield* rpc(()=>repo.readFile({ref:sha,path:'package.json'}))
        if(!file)return false
        const raw=yield* rpc(()=>file.text())
        const data:unknown=yield* Effect.try(()=>JSON.parse(raw))
        return !!data&&typeof data==='object'&&!Array.isArray(data)
      }).pipe(Effect.orElseSucceed(()=>false))
      if(!valid)facts|=4
    }
    const result=engine.treePolicy(index,facts)
    return {ok:result===0,detail:result?problems[result]:positives[index]}
  }),retry?.jobs?.map(j=>({...j,producer:j.producer??retry.id})))
  if(!retry){
    const job=jobs[2]
    const prediction:Job['prediction']=!input||job.state==='skipped'?'incomplete':
      action==='reuse'?'verified hit':action==='shadow'?job.state==='passed'?'shadow match':'shadow mismatch':
      history.length?'changed':'fresh'
    jobs[2]={...job,input,prediction,validationMs,...(prediction==='verified hit'&&producer?
      {reused:true,producer:producer.id,duration:0,timing:undefined}:{})}
  }
  const updatedAt=new Date().toISOString()
  return {
    id:'ci-'+crypto.randomUUID(),source:'artifacts',executor:'effect',projectId:project.id,title:'Repository checks',name:'Repository checks',
    number:retry?.number??0,attempt:(retry?.attempt??0)+1,branch,sha,startedAt,updatedAt,
    state:jobs.every(j=>j.state==='passed')?'passed':'failed',duration:Math.ceil((Date.parse(updatedAt)-Date.parse(startedAt))/1000),
    fingerprint, jobs,retryOf:retry?.id,event:retry?'retry':'manual'
  } satisfies Run
})
