import {createRequire} from 'node:module'
import {dirname,join} from 'node:path'
import {createHash,randomBytes} from 'node:crypto'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {createCfAuth} from '@cloudflare/workers-auth/cf'
import * as Alchemist from 'alchemy/Alchemist'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import {Deployment,type Target} from './deployment.ts'
import * as Console from 'effect/Console'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import stack from '../alchemy.run.ts'
import {releaseDigest} from '../scripts/artifact.ts'
import {attempt,capture,io,missing,required,stateDir} from '../scripts/runtime.ts'
import {validateBindings,validatePlan,workerName,type Binding} from './target.ts'

export const cfBin=join(dirname(createRequire(import.meta.url).resolve('cf/package.json')),'bin','cf')
export const Account=Schema.Struct({
  authenticated:Schema.Literal(true),tokenValid:Schema.Literal(true),
  accounts:Schema.Array(Schema.Struct({id:Schema.String,name:Schema.optional(Schema.String)})),
  profile:Schema.Struct({name:Schema.String})
})
const authError=()=>Error('Sign in with cf auth login or provide Cloudflare CI credentials.')
export const credentials=Effect.fn('Cloudflare.credentials')(function*(){
  let account=process.env.CLOUDFLARE_ACCOUNT_ID
  let token=process.env.CLOUDFLARE_API_TOKEN
  if(!token){
    // Use cf's selected profile and OAuth provider, including the OS keychain.
    // Alchemy needs a bearer credential. Never parse the CLI's files or log the result.
    const {accounts,profile}=yield* capture(process.execPath,[cfBin,'auth','whoami','--json']).pipe(
      Effect.flatMap(raw=>attempt(()=>JSON.parse(raw) as unknown)),
      Effect.flatMap(Schema.decodeUnknownEffect(Account)),
      Effect.mapError(authError))
    if(!account&&accounts.length===1)account=accounts[0].id
    yield* required(accounts.some(a=>a.id===account),'Set CLOUDFLARE_ACCOUNT_ID to one signed-in account.')
    token=yield* io(()=>{
      const noPrompt=():never=>{throw authError()}
      const auth=createCfAuth({logger:console,userAgent:'branchline',prompt:noPrompt,select:noPrompt,
        isNoDefaultValueProvidedError:()=>false})
      auth.setProfile(profile.name)
      return auth.getOAuthTokenFromLocalState()
    }).pipe(Effect.mapError(authError))
  }
  if(!account||!/^[0-9a-f]{32}$/.test(account)||!token)return yield* Effect.fail(Error('Cloudflare account or token missing.'))
  return {account,token:Redacted.make(token)}
})

type Credentials=Effect.Success<ReturnType<typeof credentials>>
export const inspect=Effect.fn('Cloudflare.inspect')(function*(auth:Credentials,name:string){
  const api='https://api.cloudflare.com/client/v4/accounts/'+auth.account+'/workers/scripts/'+name
  const response=yield* io(signal=>fetch(api+'/settings',{signal,redirect:'error',
    headers:{Authorization:'Bearer '+Redacted.value(auth.token)}}))
  const data=yield* io(()=>response.json() as Promise<{success:boolean;result?:{bindings?:Binding[]};errors?:{code:number}[]}>)
  if(response.status===404&&data.errors?.some(e=>e.code===10007))return
  if(!response.ok||!data.success||!data.result?.bindings)
    return yield* Effect.fail(Error('Could not verify the target Worker with Cloudflare ('+response.status+').'))
  return data.result.bindings
})

// The programmatic Alchemist runtime reads its provider configuration from
// the environment. Restore the CLI process on success, failure or interruption.
export function scopedEnv(values:Record<string,string>){
  return Effect.acquireRelease(Effect.sync(()=>{
    const saved=Object.entries(values).map(([name,value])=>{
      const previous=process.env[name]
      process.env[name]=value
      return {name,previous}
    })
    return saved
  }),saved=>Effect.sync(()=>{
    for(const {name,previous} of saved)
      if(previous===undefined)delete process.env[name]
      else process.env[name]=previous
  }))
}

// This deployment key seals the App's signing key and webhook secret in Studio.
// Alchemy emits secret_text. Only a non-secret fingerprint is readable on readback.
// Never rotate implicitly on a different build machine or a missing profile.
export const vaultFor=Effect.fn('Cloudflare.vault')(function*(stage:string,exists:boolean){
  yield* workerName(stage)
  const path=stateDir+'/github-'+stage+'.key'
  let key=process.env.BRANCHLINE_GITHUB_VAULT_KEY??(yield* io(()=>readFile(path,'utf8')).pipe(
    Effect.catchIf(missing,()=>Effect.succeed(undefined))))
  if(key===undefined){
    yield* required(!exists,'Missing existing GitHub vault key. Restore it to the deployment profile.')
    yield* io(()=>mkdir(stateDir,{recursive:true,mode:0o700}))
    key=randomBytes(32).toString('base64url')
    yield* io(()=>writeFile(path,key!,{mode:0o600,flag:'wx'}))
  }
  yield* required(/^[A-Za-z0-9_-]{43}$/.test(key)&&Buffer.from(key,'base64url').toString('base64url')===key,
    'The GitHub vault requires a 32-byte base64url key.')
  return {key:Redacted.make(key),id:createHash('sha256').update(key).digest('hex')}
})

export const reconcile=Effect.fn('Cloudflare.reconcile')(function*(target:Target,apply:boolean,root=process.cwd()){
  const {stage,publicKey,git,artifact}=target
  yield* required(!git,'This distribution only provisions personal dashboards.')
  const name=yield* workerName(stage)
  const auth=yield* credentials()
  const before=yield* inspect(auth,name)
  if(before&&stage!=='production')return yield* Effect.fail(Error('Recovery stage already exists.'))
  const identity={account:auth.account,name,stage}
  const vault=yield* vaultFor(stage,!!before)
  const namespace=before?yield* validateBindings(before,publicKey,git,{...identity,vaultId:vault.id}):undefined
  yield* scopedEnv({CI:'true',ALCHEMY_TELEMETRY_DISABLED:'1',
    CLOUDFLARE_ACCOUNT_ID:auth.account,CLOUDFLARE_API_TOKEN:Redacted.value(auth.token),
    BRANCHLINE_GITHUB_VAULT_ID:vault.id,
    BRANCHLINE_GITHUB_VAULT_KEY:Redacted.value(vault.key),
    BRANCHLINE_BUNDLE_DIR:root,BRANCHLINE_PUBLIC_KEY:publicKey,BRANCHLINE_BUNDLE_SHA256:artifact})
  const plan=yield* Alchemist.plan({stack,stage,operation:'deploy'})
  yield* Console.log('Alchemy · '+stage+' · '+name,plan.summary)
  yield* validatePlan(plan.summary,!!before)
  yield* required(plan.resources.length===1&&plan.resources[0].logicalId==='Studio','Unexpected Alchemy target.')
  if(!apply)return
  if(!Alchemist.hasChanges(plan)){
    yield* Console.log('Already up to date. No new release.')
    return
  }
  yield* required((yield* releaseDigest(root))===artifact,'The bundle changed during the deployment plan.')
  const {url,version}=yield* Alchemist.apply(plan)
  if(!url||!version||!new RegExp('^https://'+name+'[.][a-z0-9-]+[.]workers[.]dev/?$').test(url)||!/^[0-9a-f-]{36}$/.test(version))
    return yield* Effect.fail(Error('Alchemy returned an unexpected Worker version or URL. Check the deployment.'))
  const bindings=yield* inspect(auth,name)
  const current=yield* validateBindings(bindings??[],publicKey,git,{...identity,artifact,vaultId:vault.id})
  yield* required(!namespace||namespace===current,'The Studio namespace changed. Stop imports and check Cloudflare.')
  yield* required(!git||bindings?.some(b=>b.name==='REPOS'),'Git binding is missing.')
  return {url:new URL(url).origin,version,deployer:'alchemy' as const}
},effect=>effect.pipe(Effect.provide(Alchemist.layer()),Effect.scoped))

export const cloudflare=Layer.succeed(Deployment,{
  apply:target=>reconcile(target,true).pipe(Effect.mapError(error=>error instanceof Error?error:Error('Cloudflare deployment failed.')))
})
