import {DurableObject,WorkflowEntrypoint,type WorkflowEvent,type WorkflowStep} from 'cloudflare:workers'
import {mainPush} from './push'
import {probe} from './private-access'
import {servingStudio} from './live-version'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import * as Result from 'effect/Result'
import {PipelineError,fail,requireCI,workspace,tools,cleanEnv,decode,messageFor,execute,isolated,rpcData} from './container'
import {projectTick,buildProject,releaseProject,type BuildResult,type DeployResult} from './project-runner'
import type {ProjectTicket,ProjectPayload} from '../shared/project-ci'
import {createEngine,executePlan} from '../shared/engine'
import {commands,deploymentReceipt,payload,production,readPreview,repository,source,stages,
  type Payload,type PipelineMessage,type Source,type Ticket} from '../shared/pipeline'
import {strict,type Job} from '../shared/model'
import module from '../shared/engine.wasm'
import {openRepo,rpc} from './common'
import {workerTask} from './runtime'
import type {Studio} from './index'

export interface RunnerEnv {
  PROJECT_DEPLOY_TOKEN?:string
  RELEASE_POLICY?:string
  ENABLED:string
  STUDIO:DurableObjectNamespace<Studio>
  SLOTS:DurableObjectNamespace<Slot>
  REPOS:Artifacts
  REPO_ID:string
  ACCOUNT_ID:string
  STUDIO_ID:string
  STUDIO_OWNER:string
  STUDIO_VAULT_ID:string
  STUDIO_ORIGIN:string
  DEPLOY_TOKEN:string
}
const engine=createEngine(module)
const readMain=Effect.fn('ci.readMain')(function*(env:RunnerEnv,repo:ArtifactsRepo,branch:string=production){
  const info=yield* rpc(()=>repo.info())
  const expected='https://'+env.ACCOUNT_ID+'.artifacts.cloudflare.net/git/default/branchline.git'
  yield* requireCI(info.id===env.REPO_ID&&info.name===repository&&info.defaultBranch===production&&
    !info.source&&!info.readOnly&&info.remote===expected,'The production source identity changed.')
  const name='refs/heads/'+branch
  const listing=yield* rpc(()=>repo.listRefs({prefix:name}))
  const sha=listing.refs.find(r=>r.name===name)?.hash
  const head=yield* S.decodeUnknownEffect(source,strict)({id:info.id,sha})
  return {head,remote:expected}
})
const latest=Effect.fn('ci.latest')(function*(env:RunnerEnv,branch?:string){
  return (yield* readMain(env,yield* openRepo(env.REPOS,repository),branch)).head
},Effect.scoped)

// Acquire a fresh stub after each write, including the deployment that
// replaces the code behind the original Studio namespace.
function send(env:RunnerEnv,message:PipelineMessage){
  return rpcData(()=>env.STUDIO.getByName('studio').pipeline(message))
}
const report=Effect.fn('ci.report')(function*(env:RunnerEnv,id:string,job:Job){
  const reply=yield* send(env,{kind:'step',id,job})
  yield* requireCI(reply.status==='ok','The production lease is no longer active.')
})
const starting=(index:number):Job=>({name:stages[index],state:'running',duration:null,steps:[]})
const elapsed=(begin:number)=>Math.ceil((Date.now()-begin)/1000)
const timed=Effect.fn('ci.step')(function*<A,E,R>(env:RunnerEnv,id:string,index:number,
    task:Effect.Effect<A,E,R>,describe:(value:A)=>string){
  const job=starting(index)
  yield* report(env,id,job)
  const start=Date.now()
  const result=yield* task
  const completed=report(env,id,{...job,state:'passed',duration:elapsed(start),detail:describe(result)})
  // Activating Studio can interrupt its old RPC stub. Preserve the returned
  // version for independent verification even if a progress update is lost.
  yield* (index===8?completed.pipe(Effect.ignore):completed)
  return result
})

const checkout=Effect.fn('ci.checkout')(function*(env:RunnerEnv,container:Container,run:Ticket){
  const repo=yield* openRepo(env.REPOS,repository)
  const {head,remote}=yield* readMain(env,repo,run.branch)
  yield* requireCI(head.sha===run.sha,'The selected branch changed before checkout.')
  const token=yield* Effect.acquireRelease(rpc(()=>repo.createToken('read',300)).pipe(
    Effect.mapError(()=>new PipelineError('Could not issue a temporary read token for the production repository.'))),
    value=>rpc(()=>repo.revokeToken(value.id)).pipe(Effect.ignore))
  const clone=yield* execute(container,['git','clone','--quiet','--single-branch','--branch',run.branch??production,'--no-tags',remote,workspace],{
    cwd:'/workspace',env:{...cleanEnv,GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_COUNT:'3',
      GIT_CONFIG_KEY_0:'http.extraHeader',GIT_CONFIG_VALUE_0:'Authorization: Bearer '+token.plaintext,
      GIT_CONFIG_KEY_1:'credential.helper',GIT_CONFIG_VALUE_1:'',GIT_CONFIG_KEY_2:'http.followRedirects',GIT_CONFIG_VALUE_2:'false'}})
  yield* requireCI(clone.ok,'Git could not clone the private production repository (exit '+clone.code+').')
  const actual=yield* execute(container,['git','rev-parse','--verify','HEAD'])
  yield* requireCI(actual.ok&&actual.stdout.trim()===run.sha,'The checkout differs from the claimed commit.')
  return run.sha
},Effect.scoped)

const pack=Effect.fn('ci.transfer')(function*(container:Container){
  const result=yield* execute(container,['node','--import','tsx','scripts/runner/pack.ts'],{cwd:tools})
  yield* requireCI(result.ok&&result.stdout.length<8*1024*1024+65536,'Could not seal the verified files.')
  return yield* S.decodeUnknownEffect(payload,strict)(yield* decode(result.stdout))
})
const summary=(index:number,text:string)=>{
  const lines=text.replace(/\u001b\[[0-9;]*m/g,'').split(/[\r\n]/).map(t=>t.trim())
  const metrics=lines.filter(t=>/^(?:ok listed=\d+ picked=\d+|Blood engine built |Effect policy passed across |(?:ℹ|#) (?:tests|pass|fail) \d+$|test:(?:e2e|integration|github) passed in [\d.]+s$|\d+ passed \(|Worker and Blood policy packaged for Alchemy\.)/.test(t))
  return [commands[index].join(' '),...metrics].join(' · ').slice(0,500)
}
const runCommand=Effect.fn('ci.command')(function*(container:Container,index:number,compare=false){
  const args=index===4&&compare?[...commands[index],'--','--compare-preview']:commands[index]
  // Keep raw logs ephemeral. Only selected diagnostic lines from this
  // secret-free build are recorded on failure, bounded to a single job.
  const result=yield* execute(container,['sh','-c',
    'log=/tmp/branchline-$0; "$@" >"$log" 2>&1; code=$?; tail -c 16000 "$log"; exit "$code"',String(index),...args])
  const preview=index===4?readPreview(result.stdout):undefined
  if(result.ok&&index===4&&compare&&!preview?.trial)return {ok:false,detail:'Missing paired preview evidence.'}
  if(result.ok)return {ok:true,detail:summary(index,result.stdout),preview}
  const lines=result.stdout.replace(/\u001b\[[0-9;]*m/g,'').split(/[\r\n]/).map(t=>t.trim())
    .filter(t=>/error TS\d+|^✖ |^not ok |^Error: |^\d+\) \[|^failed |^refused |^test:\S+ failed|^AssertionError|^npm error code |^fatal: /.test(t))
    .map(t=>t.replace(/[A-Za-z0-9_+=/-]{40,}/g,'[redacted]').replace(/https?:\/\/\S+/g,'[url]'))
  return {ok:false,preview,detail:[args.join(' ')+' exited with code '+result.code+'.',...lines].join(' ').slice(0,500)}
})
const verify=Effect.fn('ci.verify')(function*(env:RunnerEnv,container:Container,run:Ticket){
  yield* timed(env,run.id,0,checkout(env,container,run),sha=>'Private '+(run.branch??production)+' · '+sha.slice(0,12))
  yield* timed(env,run.id,1,Effect.gen(function*(){
    const deps=yield* execute(container,['npm','ci','--ignore-scripts','--no-audit','--no-fund','--prefer-offline'])
    yield* requireCI(deps.ok,'npm ci failed (exit '+deps.code+'). Check the lockfile and package registry.')
  }),()=> 'npm ci · package-lock.json · Linux x86-64')
  let bundle:Payload|undefined
  const jobs=yield* executePlan(engine,'verify',index=>Effect.gen(function*(){
    yield* report(env,run.id,starting(index+2))
    if(index===5){
      const diff=yield* execute(container,['git','diff','--exit-code','--quiet','HEAD','--','.',':(exclude)shared/engine.wasm'])
      const final=yield* pack(container)
      if(!diff.ok||!bundle||bundle.artifact!==final.artifact)
        return {ok:false,detail:'The checkout or packaged assets changed during verification.'}
      return {ok:true,detail:'All checks passed · SHA-256 '+bundle.artifact}
    }
    const result=yield* runCommand(container,index,!!run.branch&&!!run.comparePreview)
    if(result.ok&&index===3)bundle=yield* pack(container)
    return result
  }),[],32,job=>report(env,run.id,job))
  if(!bundle||!jobs.every(j=>j.state==='passed'))return yield* fail('A required verification job failed.')
  return bundle
})

const promote=Effect.fn('ci.promote')(function*(env:RunnerEnv,container:Container,run:Ticket,bundle:Payload){
  yield* requireCI(!run.branch,'Feature branches cannot be promoted.')
  // The builder has already been destroyed. Re-read main after provisioning
  // this separate instance and before allowing a single production write.
  const decision=yield* send(env,{kind:'promote',id:run.id,source:yield* latest(env),artifact:bundle.artifact})
  if(decision.status==='superseded')return
  yield* requireCI(decision.status==='ok','Studio refused this promotion.')
  return yield* timed(env,run.id,8,Effect.gen(function*(){
    const result=yield* execute(container,['node','--import','tsx','scripts/runner/promote.ts','apply'],{
      cwd:tools,user:'root',env:{HOME:'/root',CI:'true',ALCHEMY_TELEMETRY_DISABLED:'1',
        CLOUDFLARE_ACCOUNT_ID:env.ACCOUNT_ID,CLOUDFLARE_API_TOKEN:env.DEPLOY_TOKEN},
      input:JSON.stringify({ticket:run,namespace:env.STUDIO_ID,publicKey:env.STUDIO_OWNER,vaultId:env.STUDIO_VAULT_ID,bundle})})
    if(!result.ok){
      // Deliberately never forward provider stdout, credentials or raw errors.
      const known=result.stderr.split('\n').find(line=>/^(?:Cloudflare inventory|Refusing an unexpected|The live CI run|The GitHub vault|Could not verify the target Worker|The received files|The Studio namespace|A promotion requires|Unexpected Alchemy target|The deployer is bound|The bundle changed|Missing production version|The serving bundle)/.test(line))
      return yield* fail('Alchemy could not promote the verified bundle. '+(known?.slice(0,180)??'Check the deployment identity and plan.'))
    }
    const receipt=yield* S.decodeUnknownEffect(deploymentReceipt,strict)(yield* decode(result.stdout.trim().split('\n').at(-1)!))
    yield* requireCI(receipt.artifact===bundle.artifact,'Alchemy returned a different bundle digest.')
    return receipt.version
  }),version=>'Alchemy reported '+version+' · awaiting live verification')
})

export class Slot extends DurableObject<RunnerEnv> {
  projectBuild(run:ProjectTicket,restore=false):Promise<BuildResult>{
    return workerTask(isolated(this.ctx.container,c=>buildProject(this.env,c,run,restore)).pipe(
      Effect.catchCause(cause=>Effect.succeed({error:messageFor(cause)}))))
  }
  projectDeploy(run:ProjectTicket,bundle:ProjectPayload):Promise<DeployResult>{
    return workerTask(isolated(this.ctx.container,c=>releaseProject(this.env,c,run,bundle)).pipe(
      Effect.catchCause(cause=>Effect.succeed({error:messageFor(cause)}))))
  }
  build(run:Ticket):Promise<Payload|{error:string}>{return workerTask(isolated(this.ctx.container,c=>verify(this.env,c,run)).pipe(
    Effect.catchCause(cause=>Effect.succeed({error:messageFor(cause)}))))}
  release(run:Ticket,bundle:Payload):Promise<string|undefined|{error:string}>{return workerTask(isolated(this.ctx.container,c=>promote(this.env,c,run,bundle)).pipe(
    Effect.catchCause(cause=>Effect.succeed({error:messageFor(cause)}))))}
}

const confirm=Effect.fn('ci.confirm')(function*(env:RunnerEnv,run:Ticket,artifact:string){
  yield* report(env,run.id,starting(9)).pipe(Effect.ignore)
  for(let attempt=0;;attempt++){
    const failure=yield* Effect.gen(function*(){
      yield* Effect.forEach(['workspace','overview','catalog','github','events','ci'],
        path=>probe(env.STUDIO_ORIGIN,path),{concurrency:3,discard:true}).pipe(
          Effect.mapError(error=>new PipelineError(error.message)))
      const version=yield* servingStudio(env.ACCOUNT_ID,env.DEPLOY_TOKEN,run,artifact).pipe(
        Effect.mapError(()=>new PipelineError('Cloudflare could not confirm this release marker, digest and 100% traffic.')))
      const reply=yield* send(env,{kind:'receipt',id:run.id,version}).pipe(
        Effect.mapError(()=>new PipelineError('The deployment receipt could not reach Studio.')))
      yield* requireCI(reply.status==='recorded','Studio did not confirm this exact version and digest ('+reply.status+').')
    }).pipe(Effect.match({onSuccess:()=>null,onFailure:error=>error instanceof PipelineError?
      error.message:'The private access check timed out or returned an invalid response.'}))
    if(!failure)return
    const delay=engine.receiptDelay(attempt)
    if(!delay)return yield* fail(failure)
    yield* Effect.sleep(delay)
  }
})
const pipeline=Effect.fn('ci.pipeline')(function*(env:RunnerEnv,expected?:string){
  if(env.ENABLED!=='true')return
  const head:Source=yield* latest(env)
  if(expected&&head.sha!==expected)return
  const main=yield* send(env,{kind:'claim',source:head,policy:env.RELEASE_POLICY})
  const claim=main.status==='idle'&&!expected?yield* send(env,{kind:'claimChecks',policy:env.RELEASE_POLICY}):main
  const run=claim.ticket
  if(claim.status!=='claimed'||!run)return
  yield* Effect.gen(function*(){
    const built=yield* rpcData<Payload|{error:string}>(()=>env.SLOTS.getByName('build-'+run.id).build(run))
    if('error' in built)return yield* fail(built.error)
    if(run.branch){
      const current=yield* latest(env,run.branch)
      const reply=yield* send(env,{kind:'finishChecks',id:run.id,sha:current.sha})
      yield* requireCI(reply.status==='ok'||reply.status==='superseded','Studio refused the branch result.')
      return
    }
    const promoted=yield* rpcData<string|undefined|{error:string}>(()=>env.SLOTS.getByName('release-'+run.id).release(run,built))
    if(!promoted)return
    if(typeof promoted!=='string')return yield* fail(promoted.error)
    yield* confirm(env,run,built.artifact)
  }).pipe(Effect.timeout('13 minutes'),Effect.catchCause(cause=>
    send(env,{kind:'stop',id:run.id,reason:messageFor(cause)}).pipe(
      Effect.andThen(fail('Branchline CI stopped. Check the private run for details.')))))
})

// Artifacts sends native push events directly to this internal Workflow.
// The single Studio lease also covers overlapping ticks and redeliveries.
export class Push extends WorkflowEntrypoint<RunnerEnv> {
  run(event:WorkflowEvent<unknown>,step:WorkflowStep){
    const env=this.env
    return workerTask(Effect.gen(function*(){
      const push=yield* S.decodeUnknownEffect(mainPush)(event.payload).pipe(Effect.orElseSucceed(()=>null))
      if(!push||/^0+$/.test(push.payload.after))return 'ignored'
      return yield* rpc(()=>step.do('Reconcile private main',{retries:{limit:0,delay:'1 second'},timeout:'14 minutes'},
        ()=>workerTask(pipeline(env,push.payload.after).pipe(Effect.as('reconciled')))))
    }))
  }
}

// No HTTP entry point. One lease for Branchline and one for opted-in GitHub
// projects. A provider outage in either lane must not interrupt the other.
export default {
  scheduled(_event:ScheduledController,env:RunnerEnv){
    return workerTask(Effect.gen(function*(){
      const results=yield* Effect.all([pipeline(env),projectTick(env)],{concurrency:2,mode:'result'})
      if(results.some(Result.isFailure))return yield* fail('CI reconciliation failed. Check the private runner.')
    }))
  }
} satisfies ExportedHandler<RunnerEnv>
