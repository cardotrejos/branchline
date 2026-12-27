import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {githubSlug} from '../shared/connection'
import {account,apiOrigin,githubId,openVault,readGitHub,seal,type Registration} from './github-api'
import {check,digest,Problem,rpc,type Env} from './common'

const callback='/github/sign-in/callback'
// Tabs can start different sign-ins. Completing or canceling one must not
// overwrite another tab's PKCE verifier or return path.
const validState=(state:string)=>/^[\w-]{43}$/.test(state)
const cookiePrefix=(state:string)=>'__Host-branchline-login-'+state+'='
export function loginHeaders(state:string,verifier=''){
  const headers=new Headers({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'})
  if(validState(state))headers.set('Set-Cookie',cookiePrefix(state)+verifier+'; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age='+(verifier?600:0))
  return headers
}
export function verifierFrom(req:Request,state:string){
  if(!validState(state))return
  const prefix=cookiePrefix(state)
  return req.headers.get('Cookie')?.split(/;\s*/).find(c=>c.startsWith(prefix))?.slice(prefix.length)
}

// No installation, callbacks to the sync App, repository grants, or offline
// access. GitHub returns an App private key too. We never request it in the
// schema or store it because identity requires just the OAuth client secret.
export function loginManifest(origin:string,owner:string){
  return {name:'Branchline Login '+owner.slice(0,17),url:origin,public:false,
    description:'Sign in to your private Branchline workspace. No repository installation is needed.',
    redirect_url:origin+'/github/sign-in/registered',callback_urls:[origin+callback],
    // GitHub requires a URL inside hook_attributes even for a disabled hook.
    request_oauth_on_install:false,hook_attributes:{url:origin+'/github/sign-in/inactive',active:false},
    default_permissions:{},default_events:[]}
}
const secret=S.Struct({client_secret:S.NonEmptyString})
const registration=S.Struct({id:githubId,slug:githubSlug,client_id:S.NonEmptyString,owner:account,
  ...secret.fields,permissions:S.Record(S.String,S.String),events:S.Array(S.String)})
export type LoginApp={origin:string;client:string;account:number;slug:string;sealed:string}
export const convertLogin=Effect.fn('github.convertLogin')(function*(env:Env,origin:string,code:string,owner:Registration){
  const result=yield* readGitHub(env,'Sign-in registration','/app-manifests/'+encodeURIComponent(code)+'/conversions',
    registration,undefined,{})
  check(result.owner.id===owner.account&&result.owner.type==='User'&&result.id!==owner.id&&
    result.client_id!==owner.client&&!result.events.length&&
    Object.entries(result.permissions).every(([name,value])=>name==='metadata'&&value==='read'),
    403,'Create a private sign-in App under the workspace owner with no additional permissions.')
  const sealed=yield* seal(env,{client_secret:result.client_secret})
  return {origin,client:result.client_id,account:owner.account,slug:result.slug,sealed} satisfies LoginApp
})

// Keep the private path, filters and drawer fragment on Branchline. GitHub
// gets one fixed callback. Only known application pages can be resumed.
export function destination(origin:string,next:string){
  check(/^\/(overview|projects|pulls|runs|deployments|issues|project|settings)?\/?([?#]|$)/.test(next)&&
    !next.startsWith('//')&&!/[\u0000-\u001f\\\u007f]/.test(next),400,'Choose a Branchline page.')
  const target=new URL(next,origin)
  check(target.origin===origin,400,'Choose a Branchline page.')
  target.searchParams.delete('signInError')
  return target.pathname+target.search+target.hash
}
export const binding=(login:LoginApp,state:string,verifier:string)=>
  digest(['github-login',login.origin,login.client,String(login.account),state,verifier].join('/'))
export const authorization=Effect.fn('github.authorizeOwner')(function*(login:LoginApp,state:string,verifier:string){
  const target=new URL('https://github.com/login/oauth/authorize')
  target.search=new URLSearchParams({client_id:login.client,redirect_uri:login.origin+callback,state,
    code_challenge:yield* digest(verifier),code_challenge_method:'S256',allow_signup:'false'}).toString()
  return target.href
})
const grant=S.Struct({access_token:S.NonEmptyString,token_type:S.String,scope:S.optional(S.String)})
const unavailable=()=>new Problem(502,'GitHub could not verify your account. Try again.')
export const verifyOwner=Effect.fn('github.verifyOwner')(function*(env:Env,login:LoginApp,code:string,verifier:string){
  const client=yield* S.decodeUnknownEffect(S.fromJsonString(secret))(yield* openVault(env,login.sealed))
  const origin=env.GITHUB_TEST_ORIGIN?apiOrigin(env):'https://github.com'
  const res=yield* Effect.tryPromise({
    try:signal=>fetch(origin+'/login/oauth/access_token',{signal,method:'POST',redirect:'manual',
      headers:{Accept:'application/json','Content-Type':'application/x-www-form-urlencoded','User-Agent':'Branchline-Studio'},
      body:new URLSearchParams({client_id:login.client,client_secret:client.client_secret,code,
        code_verifier:verifier,redirect_uri:login.origin+callback}).toString()
    }),
    catch:unavailable
  })
  if(!res.ok){
    if(res.body)yield* rpc(()=>res.body!.cancel()).pipe(Effect.ignore)
    return yield* Effect.fail(unavailable())
  }
  const token=yield* S.decodeUnknownEffect(grant)(yield* rpc(()=>res.json()))
  if(token.token_type.toLowerCase()!=='bearer'||token.scope)return yield* Effect.fail(unavailable())
  // Authorize exactly the original User ID, never a login, an email address,
  // a collaborator or the repository selection. Discard the provider token.
  const viewer=yield* readGitHub(env,'Sign-in identity','/user',account,token.access_token)
  return viewer.type==='User'&&viewer.id===login.account
},Effect.timeout('20 seconds'),Effect.catchCause(()=>Effect.fail(unavailable())))

export function finishLogin(origin:string,state:string,next:string,result:{session:string}|{error:'expired'|'denied'|'owner'|'provider'}){
  const target=new URL(destination(origin,next),origin)
  const headers=loginHeaders(state)
  if('session' in result)headers.append('Set-Cookie',result.session)
  else target.searchParams.set('signInError',result.error)
  headers.set('Location',target.href)
  return new Response(null,{status:303,headers})
}
