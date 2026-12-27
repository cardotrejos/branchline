import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import type {Project} from '../shared/model'
import {gitSha} from '../shared/pipeline'
import type {Inspection} from '../shared/project-ci'
import {packageFile,suggest} from '../shared/detect'
import {check,Problem,type Env} from './common'
import {access,account,apiOrigin,app,githubId,GithubFailure,installation,jwt,readGitHub,seal,type Registration} from './github-api'

const permissions={metadata:'read',contents:'read'}
const limited=(values:Readonly<Record<string,string>>)=>values.contents==='read'&&
  Object.entries(values).every(([name,mode])=>Object.hasOwn(permissions,name)&&mode==='read')
export function ciManifest(origin:string,owner:string){
  return {name:'Branchline CI '+owner.slice(0,19),url:origin,public:false,
    redirect_url:origin+'/github/ci/callback',setup_url:origin+'/github/ci/installed',
    request_oauth_on_install:false,setup_on_update:true,
    hook_attributes:{url:origin+'/github/ci/webhook',active:true},
    default_permissions:permissions,default_events:['push']}
}
export const convertCI=Effect.fn('ci.register')(function*(env:Env,code:string,source:Registration){
  const result=yield* readGitHub(env,'CI registration','/app-manifests/'+encodeURIComponent(code)+'/conversions',app,undefined,{})
  check(result.owner.login===source.owner&&result.owner.id===source.account&&result.owner.type==='User'&&
    result.id!==source.id&&limited(result.permissions)&&result.events.includes('push'),403,
    'Expected the workspace owner and a separate read-only CI App with push events.')
  const {pem,webhook_secret,slug,id,client_id:client}=result
  const sealed=yield* seal(env,{pem,webhook_secret})
  return {id,slug,client,owner:source.owner,account:source.account,sealed} satisfies Registration
})

const repoInfo=S.Struct({id:githubId,owner:account,archived:S.Boolean,disabled:S.Boolean,default_branch:S.String,name:S.String})
const gitRef=S.Struct({ref:S.String,object:S.Struct({type:S.Literal('commit'),sha:gitSha})})
const repos=S.Array(S.Struct({id:githubId}))
const accessScope=S.Struct({...access.fields,repositories:S.optional(repos)})
const repositoryList=S.Struct({total_count:S.Number,repositories:repos})
const repoPath=(p:Project)=>'/repos/'+encodeURIComponent(p.owner)+'/'+encodeURIComponent(p.name)
const installed=Effect.fn('ci.installation')(function*(env:Env,registration:Registration,auth:string,path:string){
  const result=yield* readGitHub(env,'CI installation',path+'/installation',installation,auth)
  if(result.account.id!==registration.account||result.account.type!=='User'||result.account.login!==registration.owner||
    result.app_id!==registration.id||result.suspended_at!==null||!limited(result.permissions))
    return yield* Effect.fail(new GithubFailure('CI installation scope',403))
  return result
})
const issue=Effect.fn('ci.issue')(function*(env:Env,auth:string,id:number,repo:number){
  const next=yield* readGitHub(env,'CI checkout grant','/app/installations/'+id+'/access_tokens',accessScope,
    auth,{repository_ids:[repo],permissions})
  const single=(ids:typeof repos.Type)=>ids.length===1&&ids[0].id===repo
  const scoped=next.repositories?single(next.repositories):yield* readGitHub(env,'CI grant scope',
    '/installation/repositories?per_page=2',repositoryList,next.token).pipe(
      Effect.match({onFailure:()=>false,onSuccess:data=>data.total_count===1&&single(data.repositories)}))
  if(!scoped||!limited(next.permissions)||!(Date.parse(next.expires_at)>Date.now()+60_000)){
    yield* revoke(env,next.token)
    return yield* Effect.fail(new GithubFailure('CI access scope',403))
  }
  return next.token
})
// Do not cache a token across operations, repositories, installations or jobs.
export const revoke=(env:Env,token:string)=>Effect.tryPromise({
  try:signal=>fetch(apiOrigin(env)+'/installation/token',{method:'DELETE',redirect:'manual',signal,
    headers:{Authorization:'Bearer '+token,'User-Agent':'Branchline-Studio','X-GitHub-Api-Version':'2026-03-10'}}),
  catch:()=>new GithubFailure('Revoke grant')
}).pipe(Effect.timeout('5 seconds'),Effect.ignore)

const entries=S.Array(S.Struct({type:S.String,name:S.String}))
const contents=S.Struct({encoding:S.Literal('base64'),type:S.Literal('file'),content:S.String.check(S.isMaxLength(512*1024))})
const discover=Effect.fn('ci.discover')(function*(env:Env,p:Project,token:string,sha:string,dir:string){
  const path=repoPath(p)+'/contents'+(dir?'/'+dir.split('/').map(encodeURIComponent).join('/'):'')
  const query='?ref='+sha
  const listing=yield* readGitHub(env,'Project directory',path+query,entries,token)
  const files=listing.filter(e=>e.type==='file').map(e=>e.name)
  if(!files.includes('package.json'))return suggest(dir,files)
  const manifest=yield* Effect.gen(function*(){
    const data=yield* readGitHub(env,'Package scripts',path+'/package.json'+query,contents,token)
    return yield* S.decodeUnknownEffect(S.fromJsonString(packageFile))(Buffer.from(data.content,'base64').toString('utf8'))
  }).pipe(Effect.orElseSucceed(()=>undefined))
  return suggest(dir,files,manifest)
})

// Every read is bound to the selected App installation, numeric repository,
// synced owner and default branch. Hints from webhooks never select a SHA.
export const currentProject=Effect.fn('ci.source')(function*(env:Env,registration:Registration,p:Project,dir?:string,branch=p.branch){
  const auth=yield* jwt(env,registration)
  const path=repoPath(p)
  const install=yield* installed(env,registration,auth,path)
  if(install.repository_selection!=='selected')return yield* Effect.fail(new GithubFailure('Select repositories',403))
  const token=yield* Effect.acquireRelease(issue(env,auth,install.id,Number(p.id.slice(3))),value=>revoke(env,value))
  const info=yield* readGitHub(env,'Project identity',path,repoInfo,token)
  if(info.owner.id!==registration.account||info.owner.login!==registration.owner||info.owner.type!=='User'||
    info.archived||info.disabled||info.default_branch!==p.branch||info.name!==p.name||'gh-'+info.id!==p.id)
    return yield* Effect.fail(new GithubFailure('Project identity',409))
  const head=yield* readGitHub(env,'Project head',path+'/git/ref/heads/'+branch.split('/').map(encodeURIComponent).join('/'),gitRef,token)
  if(head.ref!=='refs/heads/'+branch)return yield* Effect.fail(new GithubFailure('Project head',409))
  const sha=head.object.sha
  const suggestion=dir===undefined?null:yield* discover(env,p,token,sha,dir)
  return {sha,installation:install.id,suggestion}
},Effect.scoped)

export const inspectProject=Effect.fn('ci.inspect')(function*(env:Env,registration:Registration,p:Project,dir:string){
  const result=yield* currentProject(env,registration,p,dir).pipe(
    Effect.catchIf(e=>e.operation==='Select repositories'||e.status===404&&e.operation==='CI installation',()=>Effect.succeed(null)))
  if(result?.suggestion)return {installUrl:null,selected:{...result,suggestion:result.suggestion}} satisfies Inspection
  const auth=yield* jwt(env,registration)
  const existing=yield* installed(env,registration,auth,'/users/'+encodeURIComponent(registration.owner)).pipe(
    Effect.catchIf(e=>e.status===404,()=>Effect.succeed(null)))
  return {selected:null,installUrl:existing?'https://github.com/settings/installations/'+existing.id:
    'https://github.com/apps/'+registration.slug+'/installations/new?state='+p.id} satisfies Inspection
})
export const checkoutCredential=Effect.fn('ci.credential')(function*(env:Env,app:Registration,p:Project,id:number){
  const auth=yield* jwt(env,app)
  return yield* issue(env,auth,id,Number(p.id.slice(3)))
})
export const sourceProblem=(e:GithubFailure)=>new Problem(e.status===409?409:422,
  e.operation==='Project directory'?'Choose a directory that exists at this commit.':
  e.operation==='Project head'?'Check the selected branch and push a commit before running CI.':
  e.operation==='Project identity'?'The repository changed. Sync GitHub and review the default branch.':
  e.status===403||e.status===404?'Select this repository in the read-only Branchline CI App, then check access again.':
  'GitHub couldn’t verify this project. Try again shortly.')
