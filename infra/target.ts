import * as Effect from 'effect/Effect'
import type {PlanSummary} from 'alchemy/Alchemist'

export function workerName(stage:string){
  if(stage==='production')return Effect.succeed('branchline-oss')
  if(/^recovery-[a-f0-9]{8}$/.test(stage))return Effect.succeed('branchline-oss-'+stage)
  return Effect.fail(Error('Use the production stage or an isolated recovery stage.'))
}

export function validatePlan(plan:PlanSummary,exists:boolean){
  const {create,adopted,update,noop,replace,delete:removed,orphaned,run}=plan
  if(replace||removed||orphaned||run||create+adopted+update+noop!==1)
    return Effect.fail(Error('Refusing an unexpected or destructive Alchemy plan.'))
  if((exists && create)||(!exists && !create))
    return Effect.fail(Error('Cloudflare inventory and Alchemy disagree. Check the account and stage.'))
  return Effect.void
}

export type Binding={name:string;type:string;text?:string;class_name?:string;namespace_id?:string;namespace?:string}
interface Identity {account:string;name:string;stage:string;artifact?:string;vaultId?:string;release?:string}
export function validateBindings(bindings:Binding[],publicKey:string,git:boolean,identity:Identity){
  const studio=bindings.find(b=>b.name==='STUDIO'&&b.type==='durable_object_namespace')
  const owner=bindings.find(b=>b.name==='OWNER_KEY'&&b.type==='plain_text')
  if(!owner||owner.text!==publicKey)
    return Effect.fail(Error('This Worker belongs to another owner profile. Restore the original local key before deploying.'))
  if(studio?.class_name!=='Studio'||!studio.namespace_id)
    return Effect.fail(Error('Expected the existing Studio SQLite namespace. No replacement is allowed.'))
  // Alchemy v2 adds these five runtime variables to external Workers. The
  // initial Wrangler installation has none. Reject partial or foreign sets.
  const metadata=new Map([
    ['ALCHEMY_CLOUDFLARE_ACCOUNT_ID',identity.account],['ALCHEMY_PHASE','runtime'],
    ['ALCHEMY_STAGE',identity.stage],['ALCHEMY_WORKER_NAME',identity.name],['ALCHEMY_STACK_NAME','Branchline']
  ])
  const secret=bindings.find(b=>b.name==='GITHUB_VAULT_KEY')
  const keyId=bindings.find(b=>b.name==='GITHUB_VAULT_ID')
  if((secret||keyId||identity.vaultId)&&(secret?.type!=='secret_text'||keyId?.type!=='plain_text'||
    !identity.vaultId||keyId.text!==identity.vaultId))
    return Effect.fail(Error('The GitHub vault key does not match the deployed Studio. Restore the original vault key.'))
  const marker=bindings.find(b=>b.name==='BRANCHLINE_RELEASE')
  if((marker||identity.release)&&(marker?.type!=='plain_text'||!/^cloud-[0-9a-f-]{36}:[0-9a-f]{40}$/.test(marker.text??'')||
    (identity.release&&identity.release!==marker.text)))
    return Effect.fail(Error('The live CI run does not match this promotion.'))
  const personal=bindings.find(b=>b.name==='BRANCHLINE_INSTALL')
  if(identity.name.startsWith('branchline-oss')&&
    (personal?.type!=='plain_text'||personal.text!=='cli-v1'||!secret||!keyId||bindings.filter(b=>metadata.has(b.name)).length!==metadata.size))
    return Effect.fail(Error('Expected a matching Branchline personal installation.'))
  const managed=['BRANCHLINE_INSTALL','BRANCHLINE_RELEASE','GITHUB_VAULT_KEY','GITHUB_VAULT_ID','STUDIO','REPOS','ASSETS','CF_VERSION_METADATA','OWNER_KEY','BRANCHLINE_BUNDLE_SHA256']
  if(bindings.some(b=>!managed.includes(b.name)&&!metadata.has(b.name)))
    return Effect.fail(Error('Unmanaged Worker bindings exist. Reconcile the stack before deploying.'))
  const runtime=bindings.filter(b=>metadata.has(b.name))
  if((identity.artifact||runtime.length)&&(runtime.length!==metadata.size||
    runtime.some(b=>b.type!=='plain_text'||b.text!==metadata.get(b.name))))
    return Effect.fail(Error('Unexpected Alchemy runtime identity. Check account, stack and stage.'))
  const digest=bindings.find(b=>b.name==='BRANCHLINE_BUNDLE_SHA256')
  if((digest||identity.artifact)&&(digest?.type!=='plain_text'||!/^[0-9a-f]{64}$/.test(digest.text??'')||
    (identity.artifact&&digest.text!==identity.artifact)))
    return Effect.fail(Error('The serving bundle differs from the verified release.'))
  if(!bindings.some(b=>b.name==='ASSETS'&&b.type==='assets')||
    !bindings.some(b=>b.name==='CF_VERSION_METADATA'&&b.type==='version_metadata'))
    return Effect.fail(Error('The dashboard or version binding is missing.'))
  const repos=bindings.find(b=>b.name==='REPOS')
  if(repos&&(!git||repos.type!=='artifacts'||repos.namespace!=='default'))
    return Effect.fail(Error('The existing Git binding would change. Check the deployment target.'))
  return Effect.succeed(studio.namespace_id)
}
