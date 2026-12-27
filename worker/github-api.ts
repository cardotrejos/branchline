import {buttonKeys} from './installation'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {createPrivateKey} from 'node:crypto'
import {CompactEncrypt,SignJWT,base64url,compactDecrypt,importPKCS8} from 'jose'
import {githubSlug} from '../shared/connection'
import {githubEvents} from '../shared/engine'
import {check,isLoopback,Problem,rpc,type Env} from './common'

// The sync App has no Contents, Actions write, user permissions or OAuth
// grant. A distinct App authenticates the owner without repository access.
const permissions={actions:'read',checks:'read',deployments:'read',issues:'read',
  metadata:'read',pull_requests:'read',statuses:'read'} as const
const events=githubEvents.slice(2)
export function manifestFor(origin:string,owner:string){
  return {name:'Branchline '+owner.slice(0,21),url:origin,public:false,
    redirect_url:origin+'/github/callback',setup_url:origin+'/github/installed',
    request_oauth_on_install:false,setup_on_update:true,
    hook_attributes:{url:origin+'/github/webhook',active:true},
    default_permissions:permissions,default_events:events}
}
export const githubId=S.Number.check(S.isInt(),S.isGreaterThan(0),S.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
export const account=S.Struct({login:S.String,id:githubId,type:S.String})
const grants=S.Record(S.String,S.String)
const material=S.Struct({pem:S.NonEmptyString,webhook_secret:S.NonEmptyString})
export const app=S.Struct({id:githubId,slug:githubSlug,client_id:S.NonEmptyString,owner:account,
  permissions:grants,events:S.Array(S.String),...material.fields})
export const installation=S.Struct({id:githubId,app_id:githubId,account,permissions:grants,
  repository_selection:S.Literals(['all','selected']),suspended_at:S.NullOr(S.String)})
export const access=S.Struct({token:S.NonEmptyString,expires_at:S.String,permissions:grants})
export type Installed=typeof installation.Type
export type Registration={id:number;slug:string;client:string;owner:string;account:number;sealed:string}
export type InstallationToken={token:string;until:number;installation:number}

const encoder=new TextEncoder()
const toKey=(env:Env)=>{
  const raw=env.GITHUB_VAULT_KEY??buttonKeys(env)?.key
  check(raw,503,'GitHub App registration is unavailable.')
  const key=base64url.decode(raw)
  check(key.byteLength===32,503,'Check the GitHub vault binding.')
  return key
}
export const seal=Effect.fn('github.seal')(function*(env:Env,secrets:typeof material.Type|{client_secret:string}){
  const packed=encoder.encode(JSON.stringify(secrets))
  return yield* rpc(()=>new CompactEncrypt(packed).setProtectedHeader({alg:'dir',enc:'A256GCM'}).encrypt(toKey(env)))
})
export const openVault=Effect.fn('github.openVault')(function*(env:Env,sealed:string){
  const result=yield* rpc(()=>compactDecrypt(sealed,toKey(env),
    {keyManagementAlgorithms:['dir'],contentEncryptionAlgorithms:['A256GCM']}))
  return new TextDecoder().decode(result.plaintext)
},Effect.catchCause(()=>Effect.fail(new Problem(503,'Unable to unlock the GitHub App.'))))
const unseal=Effect.fn('github.unseal')(function*(env:Env,credentials:Registration){
  return yield* S.decodeUnknownEffect(S.fromJsonString(material))(yield* openVault(env,credentials.sealed))
},Effect.catchCause(()=>Effect.fail(new Problem(503,'Unable to unlock the GitHub App.'))))

// The caller only receives an operation label and a status. Provider bodies,
// signed URLs, transport errors and auth material never enter operator reports.
export class GithubFailure extends Data.TaggedError('GithubFailure')<{
  operation:string;status:number;minimum:number
}>{
  constructor(operation:string,status=0,minimum=0){super({operation,status,minimum})}
}
export function apiOrigin(env:Env){
  if(!env.GITHUB_TEST_ORIGIN)return 'https://api.github.com'
  // Only a disposable local workerd config may supply this binding. Alchemy
  // refuses unknown bindings, and a production vault cannot use a local API.
  const url=new URL(env.GITHUB_TEST_ORIGIN)
  check(isLoopback(url)&&!env.GITHUB_VAULT_ID,500,'Unexpected GitHub API binding.')
  return url.origin
}
function minimumDelay(response:Response){
  const remaining=response.headers.get('x-ratelimit-remaining')
  const retry=Number(response.headers.get('retry-after'))
  const reset=Number(response.headers.get('x-ratelimit-reset'))
  const seconds=Math.max(remaining==='0'?reset-Date.now()/1000:0,retry,response.status===429?60:0)
  return Number.isFinite(seconds)?Math.max(0,Math.ceil(seconds)):60
}
export function readGitHub<A,I>(env:Env,operation:string,path:string,schema:S.Codec<A,I>,
  bearer?:string,body?:object){
  return Effect.gen(function*(){
    const res=yield* Effect.tryPromise({
      try:signal=>fetch(apiOrigin(env)+path,{signal,method:body?'POST':'GET',redirect:'manual',
        headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2026-03-10',
          'User-Agent':'Branchline-Studio','Content-Type':'application/json',
          ...(bearer?{Authorization:'Bearer '+bearer}:{})},body:body?JSON.stringify(body):undefined}),
      catch:()=>new GithubFailure(operation)})
    if(!res.ok){
      if(res.body)yield* rpc(()=>res.body!.cancel()).pipe(Effect.ignore)
      return yield* Effect.fail(new GithubFailure(operation,res.status,minimumDelay(res)))
    }
    const raw=yield* rpc(()=>res.json()).pipe(Effect.mapError(()=>new GithubFailure(operation)))
    return yield* S.decodeUnknownEffect(schema)(raw).pipe(Effect.mapError(()=>new GithubFailure(operation+' response')))
  }).pipe(Effect.timeout('15 seconds'),Effect.mapError(e=>e instanceof GithubFailure?e:new GithubFailure(operation)))
}
function scoped(granted:typeof grants.Type){
  return Object.keys(granted).every(key=>Object.hasOwn(permissions,key)&&granted[key]==='read')&&
    Object.keys(permissions).every(key=>key==='metadata'||granted[key]==='read')
}

export const convertManifest=Effect.fn('github.convert')(function*(env:Env,code:string,expected:string){
  const result=yield* readGitHub(env,'App registration','/app-manifests/'+encodeURIComponent(code)+'/conversions',app,undefined,{})
  check(result.owner.login===expected&&result.owner.type==='User'&&scoped(result.permissions)&&
    events.every(name=>result.events.includes(name)),403,'The returned App does not match this owner or its read-only scope.')
  const {id,slug,client_id:client,owner,pem,webhook_secret}=result
  const sealed=yield* seal(env,{pem,webhook_secret})
  return {id,slug,client,owner:expected,account:owner.id,sealed} satisfies Registration
})
export const jwt=Effect.fn('github.appJwt')(function*(env:Env,registration:Registration){
  const {pem}=yield* unseal(env,registration)
  const key=yield* rpc(()=>importPKCS8(createPrivateKey(pem).export({type:'pkcs8',format:'pem'}).toString(),'RS256'))
  const now=Math.floor(Date.now()/1000)
  return yield* rpc(()=>new SignJWT({}).setProtectedHeader({alg:'RS256'}).setIssuer(registration.client)
    .setIssuedAt(now-60).setExpirationTime(now+480).sign(key))
},Effect.catchCause(()=>Effect.fail(new GithubFailure('App authentication'))))

export const findInstallation=Effect.fn('github.installation')(function*(env:Env,registration:Registration){
  const auth=yield* jwt(env,registration)
  const result=yield* readGitHub(env,'Installation','/users/'+encodeURIComponent(registration.owner)+'/installation',installation,auth)
  if(result.app_id!==registration.id||result.account.login!==registration.owner||
    result.account.id!==registration.account||result.account.type!=='User'||!scoped(result.permissions))
    return yield* Effect.fail(new GithubFailure('Installation scope',403))
  return result
})
export const installationToken=Effect.fn('github.token')(function*(env:Env,registration:Registration,id:number){
  const auth=yield* jwt(env,registration)
  const next=yield* readGitHub(env,'Access token','/app/installations/'+id+'/access_tokens',access,auth,{permissions})
  const until=Date.parse(next.expires_at)
  if(!(until>Date.now()+60_000)||!scoped(next.permissions))return yield* Effect.fail(new GithubFailure('Access scope',403))
  return {token:next.token,until,installation:id} satisfies InstallationToken
})

// Only the delivery index is read. Individual delivery details would expose
// the original payload and headers, which are not needed for reconciliation.
const receipts=S.Array(S.Struct({
  guid:S.String,delivered_at:S.String,event:S.String,
  installation_id:S.optional(S.NullOr(githubId)),repository_id:S.optional(S.NullOr(githubId)),
  status_code:S.optional(S.NullOr(S.Number))
}))
export const deliveryIndex=Effect.fn('github.deliveries')(function*(env:Env,registration:Registration){
  const auth=yield* jwt(env,registration)
  return yield* readGitHub(env,'Delivery index','/app/hook/deliveries?per_page=100',receipts,auth)
})

const ownerHint=S.Struct({id:githubId})
const maybeSha=S.optional(S.NullOr(S.String))
const headHint=S.Struct({head_sha:maybeSha})
const associated=S.optional(S.Array(S.Struct({head:S.optional(S.Struct({sha:maybeSha}))})))
const hint=S.Struct({
  installation:S.optional(S.Struct({id:githubId,app_id:S.optional(githubId),account:S.optional(ownerHint)})),
  repository:S.optional(S.Struct({id:githubId,owner:ownerHint})),
  action:S.optional(S.String),
  ref:S.optional(S.String),after:maybeSha,deleted:S.optional(S.Boolean),
  repositories_removed:S.optional(S.Array(ownerHint))
})
// Optional targeting fields can change independently of the identity envelope.
// A missing or unfamiliar shape widens the read instead of rejecting the event.
const target=S.Struct({
  workflow_run:S.optional(S.Struct({...headHint.fields,id:S.optional(githubId),pull_requests:associated})),
  workflow_job:S.optional(S.Struct({...headHint.fields,run_id:S.optional(githubId)})),
  check_run:S.optional(S.Struct({...headHint.fields,pull_requests:associated})),
  check_suite:S.optional(S.Struct({...headHint.fields,pull_requests:associated})),
  pull_request:S.optional(S.Struct({head:S.optional(S.Struct({sha:maybeSha}))})),
  sha:maybeSha
})
const webhookLimit=25*1024*1024
// Content-Length can be absent for streamed deliveries. Bound the bytes as
// they arrive, and close the reader on rejection, timeout or interruption.
const deliveryBytes=(body:ReadableStream<Uint8Array>)=>Effect.acquireUseRelease(
  Effect.sync(()=>body.getReader()),
  reader=>Effect.gen(function*(){
    const chunks:Uint8Array[]=[]
    let size=0
    for(;;){
      const chunk=yield* rpc(()=>reader.read())
      if(chunk.done)break
      size+=chunk.value.byteLength
      check(size<=webhookLimit,413,'Delivery too large.')
      chunks.push(chunk.value)
    }
    const bytes=new Uint8Array(size)
    let offset=0
    for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength}
    return bytes
  }),
  reader=>rpc(()=>reader.cancel()).pipe(Effect.ignore,Effect.ensuring(Effect.sync(()=>reader.releaseLock())))
).pipe(Effect.timeout('8 seconds'),Effect.mapError(()=>new Problem(400,'Could not read GitHub delivery.')))

export const verifyWebhook=Effect.fn('github.webhook')(function*(env:Env,registration:Registration,req:Request){
  const signature=req.headers.get('X-Hub-Signature-256')??''
  const delivery=req.headers.get('X-GitHub-Delivery')??''
  const event=req.headers.get('X-GitHub-Event')??''
  check(/^sha256=[\da-f]{64}$/.test(signature),401,'Invalid delivery signature.')
  check(/^[a-fA-F0-9-]{16,64}$/.test(delivery)&&/^[a-z_]{1,64}$/.test(event),400,'Invalid delivery headers.')
  check(req.headers.get('Content-Type')?.split(';')[0].trim()==='application/json',415,'Expected a JSON delivery.')
  check(Number(req.headers.get('Content-Length')??0)<=webhookLimit,413,'Delivery too large.')
  check(req.body,400,'Expected a GitHub delivery.')
  const raw=yield* deliveryBytes(req.body)
  const {webhook_secret}=yield* unseal(env,registration)
  const key=yield* rpc(()=>crypto.subtle.importKey('raw',encoder.encode(webhook_secret),{name:'HMAC',hash:'SHA-256'},false,['verify']))
  const bytes=Uint8Array.from(signature.slice(7).match(/../g)!,v=>parseInt(v,16))
  check(yield* rpc(()=>crypto.subtle.verify('HMAC',key,bytes,raw)),401,'Invalid delivery signature.')
  const json=yield* S.decodeUnknownEffect(S.fromJsonString(S.Unknown))(new TextDecoder().decode(raw)).pipe(
    Effect.mapError(()=>new Problem(400,'Invalid GitHub delivery.')))
  const parsed=yield* S.decodeUnknownEffect(hint)(json).pipe(Effect.mapError(()=>new Problem(400,'Invalid GitHub delivery.')))
  const fields=yield* S.decodeUnknownEffect(target)(json).pipe(Effect.orElseSucceed(():typeof target.Type=>({})))
  const run=event==='workflow_run'?fields.workflow_run?.id:event==='workflow_job'?fields.workflow_job?.run_id:undefined
  const object=event==='workflow_run'?fields.workflow_run:event==='check_run'?fields.check_run:
    event==='check_suite'?fields.check_suite:undefined
  const main=event==='workflow_job'?fields.workflow_job?.head_sha:event==='status'?fields.sha:
    event==='pull_request'||event==='pull_request_review'?fields.pull_request?.head?.sha:object?.head_sha
  const heads=[main,...(object?.pull_requests??[]).map(r=>r.head?.sha)]
    .filter((sha):sha is string=>!!sha&&/^[0-9a-f]{40}$/.test(sha))
  return {event,delivery,...parsed,run,heads}
})
