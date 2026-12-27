import * as Alchemy from 'alchemy'
import * as Alchemist from 'alchemy/Alchemist'
import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import * as S from 'effect/Schema'
import {stat} from 'node:fs/promises'
import {releaseMarker} from '../shared/pipeline.ts'
import {projectReceipt,projectTarget,type ProjectPayload,type ProjectTicket} from '../shared/project-ci.ts'
import {currentDeployment,managedProject,projectStack,projectStage,soleVersion} from '../shared/project-target.ts'
import {io,missing,required} from '../scripts/runtime.ts'
import {prepareOutput} from '../scripts/runner/project-files.ts'
import {credentials,inspect} from './cloudflare.ts'
import {validatePlan} from './target.ts'

// A project cannot supply Alchemy code, bindings, resources, a script name,
// a domain or a provider configuration. Inline script text is uploaded as
// one ESM module without importing or bundling it in this process.
const directory='/workspace/site'
export function projectStackFor(run:ProjectTicket,script:string,artifact:string){
  return Alchemy.Stack(projectStack,{providers:Cloudflare.providers(),state:Alchemy.localState()},Effect.gen(function*(){
    const worker=yield* Cloudflare.Worker('Project',{
      name:projectTarget(run.projectId),script,compatibility:{date:'2026-12-01',flags:['nodejs_compat','global_fetch_strictly_public']},
      workersDev:{enabled:true,previewsEnabled:false},observability:{enabled:false},
      ...(run.recipe.deploy==='static'?{assets:{directory,notFoundHandling:'single-page-application' as const}}:{}),
      env:{BRANCHLINE_PROJECT:run.projectId,BRANCHLINE_BUNDLE_SHA256:artifact,BRANCHLINE_RELEASE:releaseMarker(run)}
    }).pipe(Alchemy.AdoptPolicy.adopt(run.previous!==null),Alchemy.RemovalPolicy.protect())
    return {url:worker.url,version:worker.versionId}
  }))
}
const inventory=Effect.fn('project.inventory')(function*(run:ProjectTicket){
  const auth=yield* credentials()
  const name=projectTarget(run.projectId)
  const existing=yield* inspect(auth,name)
  if(!run.previous){
    yield* required(!existing,'Refusing to replace an existing Cloudflare Worker.')
    return
  }
  yield* required(existing&&managedProject(existing,auth.account,run),'Refusing a missing or unmanaged target.')
  const response=yield* io(signal=>fetch('https://api.cloudflare.com/client/v4/accounts/'+auth.account+
    '/workers/scripts/'+name+'/deployments',{signal,redirect:'error',headers:{Authorization:'Bearer '+Redacted.value(auth.token)}}))
  const data=yield* S.decodeUnknownEffect(currentDeployment)(yield* io(()=>response.json()))
  yield* required(response.ok&&soleVersion(data)===run.previous,'The active version changed outside Branchline.')
})

export const publishProject=Effect.fn('project.publish')(function*(run:ProjectTicket,output:ProjectPayload,apply:boolean){
  const clean=yield* io(()=>stat('.alchemy/state')).pipe(Effect.as(false),Effect.catchIf(missing,()=>Effect.succeed(true)))
  yield* required(clean&&run.recipe.deploy!=='off'&&process.env.CLOUDFLARE_API_TOKEN&&process.env.CLOUDFLARE_ACCOUNT_ID,
    'A project release requires a fresh deployer with a dedicated credential.')
  const script=yield* prepareOutput(run.recipe,output,directory)
  yield* inventory(run)
  const stack=projectStackFor(run,script,output.artifact)
  const plan=yield* Alchemist.plan({stack,stage:projectStage(run),operation:'deploy'})
  yield* validatePlan(plan.summary,!!run.previous)
  yield* required(plan.resources.length===1&&plan.resources[0].logicalId==='Project'&&
    plan.resources[0].resourceType==='Cloudflare.Worker'&&plan.actions.length===0&&Alchemist.hasChanges(plan),
    'Unexpected project deployment plan.')
  if(!apply)return
  // Re-check the last verified version immediately before the only write.
  yield* inventory(run)
  const {url,version}=yield* Alchemist.apply(plan)
  yield* required(url&&url.startsWith('https://'+projectTarget(run.projectId)+'.')&&version!==run.previous,
    'Unexpected project address or version.')
  return yield* S.decodeUnknownEffect(projectReceipt)({url:url?.replace(/\/$/,''),version,artifact:output.artifact})
},effect=>effect.pipe(Effect.provide(Alchemist.layer()),Effect.scoped))
