import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {createEngine,executePlan,workflows} from '../shared/engine'
import {strict,type Job} from '../shared/model'
import {projectTarget,projectTicket,projectReceipt,projectPayload,type ProjectMessage,type ProjectPayload,
  type ProjectReceipt,type ProjectTicket} from '../shared/project-ci'
import {currentDeployment,projectAddress,projectSettings,managedProject,soleVersion} from '../shared/project-target'
import module from '../shared/engine.wasm'
import {rpc} from './common'
import {withBuildLease} from './project-lease'
import {inspectSeal} from './seals'
import {PipelineError,fail,requireCI,workspace,tools,cleanEnv,decode,messageFor,execute,rpcData} from './container'
import type {RunnerEnv} from './runner'

export type BuildResult={error:string}|{bundle:ProjectPayload|null}
export type DeployResult={error:string}|{receipt:ProjectReceipt}|{superseded:true}
const engine=createEngine(module)
const send=(env:RunnerEnv,msg:ProjectMessage)=>rpcData(()=>env.STUDIO.getByName('studio').projectPipeline(msg))
const report=Effect.fn('ci.project.step')(function*(env:RunnerEnv,id:string,job:Job){
  const result=yield* send(env,{kind:'step',id,job})
  yield* requireCI(result.status==='ok','The project lease or configuration changed.')
})
const revoke=Effect.fn('ci.project.revoke')(function*(token:string){
  const response=yield* Effect.tryPromise({
    try:signal=>fetch('https://api.github.com/installation/token',{method:'DELETE',signal,redirect:'manual',
      headers:{'User-Agent':'Branchline-Runner','X-GitHub-Api-Version':'2026-03-10',Authorization:'Bearer '+token}}),
    catch:()=>new PipelineError('Could not retire the temporary checkout grant.')
  })
  yield* requireCI(response.status===204,'GitHub did not confirm checkout grant revocation.')
},task=>task.pipe(Effect.timeout('10 seconds')))

// Git receives its one-repository grant through the clone process environment
// only. Revoke it before checkout, cleanly failing if GitHub cannot confirm.
const checkout=Effect.fn('ci.project.checkout')(function*(env:RunnerEnv,c:Container,run:ProjectTicket){
  // Only the clone is interruptible between taking and retiring its grant.
  const clone=yield* Effect.uninterruptibleMask(restore=>Effect.gen(function*(){
    const reply=yield* send(env,{kind:'checkout',id:run.id})
    if(reply.status!=='ok'||!reply.credential)return yield* fail('GitHub access or the default branch changed.')
    const token=reply.credential
    const remote='https://github.com/'+run.owner+'/'+run.name+'.git'
    const result=yield* Effect.exit(restore(execute(c,['git','clone','--quiet','--no-checkout','--single-branch','--depth','1',
      '--no-tags','--branch',run.branch,'--',remote,workspace],{cwd:'/workspace',
      env:{...cleanEnv,GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_COUNT:'3',
        GIT_CONFIG_KEY_0:'http.extraHeader',GIT_CONFIG_VALUE_0:'Authorization: Basic '+btoa('x-access-token:'+token),
        GIT_CONFIG_KEY_1:'credential.helper',GIT_CONFIG_VALUE_1:'',GIT_CONFIG_KEY_2:'http.followRedirects',GIT_CONFIG_VALUE_2:'false'}
    })))
    yield* revoke(token)
    return yield* result
  }))
  yield* requireCI(clone.ok,'Git could not read the selected default branch (exit '+clone.code+').')
  const head=yield* execute(c,['git','rev-parse','--verify','HEAD'])
  yield* requireCI(head.ok&&head.stdout.trim()===run.sha,'GitHub advanced before checkout. Start a new run.')
  const selected=yield* execute(c,['git','checkout','--quiet','--detach',run.sha])
  yield* requireCI(selected.ok,'Could not check out the pinned commit.')
  // Resolve the chosen package directory in the fresh checkout.
  if(run.recipe.directory){
    const path=workspace+'/'+run.recipe.directory
    const result=yield* execute(c,['realpath','-e','--',path])
    yield* requireCI(result.ok&&result.stdout.trim()===path,'The working directory moved or contains a symlink.')
  }
  return 'GitHub · '+run.branch+' · '+run.sha.slice(0,12)
})

const command=Effect.fn('ci.project.command')(function*(c:Container,run:ProjectTicket,cmd:string){
  if(!cmd)return 'No dependency installation requested.'
  const cwd=workspace+(run.recipe.directory?'/'+run.recipe.directory:'')
  // A reviewed command can execute repository code. Only the isolated,
  // unprivileged build container may run it. Do not forward arbitrary logs.
  const result=yield* execute(c,['sh','-c',
    'log=$(mktemp) || exit 2; sh -ec "$1" >"$log" 2>&1; code=$?; tail -c 8192 "$log"; rm -f "$log"; exit "$code"',
    'branchline',cmd],{cwd,env:{...cleanEnv,CI:'true',COREPACK_ENABLE_DOWNLOAD_PROMPT:'0',GOTELEMETRY:'off',
    PATH:'/usr/local/bin:/usr/bin:/bin:/home/node/go/bin'}})
  const metrics=result.stdout.split(/[\r\n]+/).map(s=>s.trim()).filter(s=>
    /^(?:# (?:pass|fail|tests|suites) \d+|\d+ (?:passed|failed|tests)|(?:TS|ERR_PNPM_)[A-Z0-9_]+)$/.test(s))
  yield* requireCI(result.ok,'Command exited with code '+result.code+'. '+cmd.slice(0,340)+
    (metrics.length?' · '+metrics.slice(-3).join(' · '):''))
  return [cmd,...metrics.slice(-3)].join(' · ').slice(0,500)
})
const pack=Effect.fn('ci.project.seal')(function*(c:Container,run:ProjectTicket){
  const output=yield* execute(c,['node','--import','tsx','scripts/runner/project-pack.ts'],
    {cwd:tools,input:JSON.stringify(run.recipe)})
  yield* requireCI(output.ok&&output.stdout.length<8*1024*1024,
    'Check '+run.recipe.output+' and the output type. Publish up to 256 files and 5 MiB without symlinks or source maps.')
  return yield* S.decodeUnknownEffect(projectPayload,strict)(yield* decode(output.stdout))
})
export const buildProject=Effect.fn('ci.project.build')(function*(env:RunnerEnv,c:Container,run:ProjectTicket,restore=false){
  let bundle:ProjectPayload|null=null
  const task=Effect.fn('ci.project.job')(function*(i:number){
    const plan=run.recipe
    if(i===0)return yield* checkout(env,c,run)
    if(restore&&i>=3){
      yield* requireCI(plan.reuse&&plan.review&&plan.deploy!=='off','Unexpected restoration request.')
      return i===5?'Fresh checks passed. The sealed build needs a new decision.':'Verified output restored by the controller.'
    }
    if(i<4)return yield* command(c,run,[plan.install,plan.test,plan.build][i-1])
    if(i===4){
      if(plan.deploy==='off')return 'Build completed in a disposable workspace. No output will be published.'
      bundle=yield* pack(c,run)
      return bundle.files.length+' files · SHA-256 '+bundle.artifact
    }
    if(bundle){
      const final=yield* pack(c,run)
      yield* requireCI(bundle.artifact===final.artifact,'The build output changed during verification.')
    }
    return bundle?'Checks passed. Sealed output ready for Alchemy.':'Checks passed. Deployments are off.'
  })
  const build=executePlan(engine,'project',i=>Effect.gen(function*(){
    yield* report(env,run.id,{name:workflows.project[i],state:'running',duration:null,steps:[]})
    return yield* task(i).pipe(Effect.match({onSuccess:detail=>({ok:true,detail}),
      onFailure:e=>({ok:false,detail:e instanceof PipelineError?e.message:'The step timed out or could not finish.'})}))
  }),[],32,job=>report(env,run.id,job))
  const jobs=yield* withBuildLease(build,send(env,{kind:'lease',id:run.id})).pipe(
    Effect.catchTag('BuildLeaseEnded',()=>fail('The project build lease ended.')))
  yield* requireCI(jobs.length===6&&jobs.every(j=>j.state==='passed'),'A prerequisite failed.')
  return {bundle:bundle as ProjectPayload|null}
})

export const releaseProject=Effect.fn('ci.project.release')(function*(env:RunnerEnv,c:Container,run:ProjectTicket,bundle:ProjectPayload){
  const token=env.PROJECT_DEPLOY_TOKEN
  if(!token||token===env.DEPLOY_TOKEN||run.recipe.deploy==='off')return yield* fail('Check the project deployment credential.')
  const decision=yield* send(env,{kind:'promote',id:run.id,artifact:bundle.artifact})
  if(decision.status==='superseded')return {superseded:true} as const
  yield* requireCI(decision.status==='ok','The release no longer matches the selected head or settings.')
  const result=yield* execute(c,['node','--import','tsx','scripts/runner/project-deploy.ts','apply'],{
    cwd:tools,user:'root',env:{HOME:'/root',CI:'true',ALCHEMY_TELEMETRY_DISABLED:'1',
      CLOUDFLARE_ACCOUNT_ID:env.ACCOUNT_ID,CLOUDFLARE_API_TOKEN:token},input:JSON.stringify({run,output:bundle})})
  if(!result.ok){
    const lines=result.stderr.split('\n')
    if(lines.some(l=>/^Refusing (?:to replace|a missing)|^The active version changed/.test(l)))
      return yield* fail('The target exists or changed outside Branchline. Check the last verified version.')
    return yield* fail('Alchemy could not publish this output. Check the Worker bundle, target and deployment permissions.')
  }
  const receipt=yield* S.decodeUnknownEffect(projectReceipt,strict)(yield* decode(result.stdout.trim().split('\n').at(-1)!))
  yield* requireCI(receipt.artifact===bundle.artifact&&receipt.version!==run.previous&&
    receipt.url.startsWith('https://'+projectTarget(run.projectId)+'.'),'Unexpected project deployment receipt.')
  return {receipt}
})

// Verify the provider independently of the new site's response body. The site
// cannot vouch for its own identity and never receives a Cloudflare token.
function liveRead<A,I>(env:RunnerEnv,name:string,path:string,schema:S.Codec<A,I>){
  return Effect.gen(function*(){
    const response=yield* Effect.tryPromise({
      try:signal=>fetch('https://api.cloudflare.com/client/v4/accounts/'+env.ACCOUNT_ID+'/workers/scripts/'+name+path,
        {headers:{Authorization:'Bearer '+env.PROJECT_DEPLOY_TOKEN},redirect:'manual',signal}),
      catch:()=>new PipelineError('Could not read Cloudflare deployment state.')
    })
    yield* requireCI(response.ok,'Cloudflare could not confirm this Worker.')
    return yield* S.decodeUnknownEffect(schema)(yield* rpc(()=>response.json()))
  }).pipe(Effect.timeout('8 seconds'))
}
export const confirmProject=Effect.fn('ci.project.confirm')(function*(env:RunnerEnv,run:ProjectTicket,receipt:ProjectReceipt){
  const name=projectTarget(run.projectId)
  const started=yield* send(env,{kind:'verify',id:run.id,version:receipt.version})
  yield* requireCI(started.status==='ok','The release lost its verification lease.')
  for(let attempt=0;;attempt++){
    const verified=yield* Effect.gen(function*(){
      const [settings,active]=yield* Effect.all([liveRead(env,name,'/settings',projectSettings),
        liveRead(env,name,'/deployments',currentDeployment),liveRead(env,name,'/subdomain',projectAddress)],{concurrency:3})
      yield* requireCI(soleVersion(active)===receipt.version&&managedProject(settings.result.bindings,
        env.ACCOUNT_ID,run,receipt.artifact),'Unexpected live version or digest.')
      const reply=yield* send(env,{kind:'receipt',id:run.id,receipt})
      yield* requireCI(reply.status==='recorded','Could not record this version.')
    }).pipe(Effect.isSuccess)
    if(verified)return
    const delay=engine.receiptDelay(attempt)
    if(!delay)return yield* fail('Cloudflare could not confirm 100% traffic and the expected version. Check the Worker before retrying.')
    yield* Effect.sleep(delay)
  }
})

// A restart after reserving the write grants only a provider read. Never
// invoke the deployer again for an attempt with an outstanding intent.
const reconcileReceipt=Effect.fn('ci.project.reconcileReceipt')(function*(env:RunnerEnv,run:ProjectTicket,artifact:string){
  const name=projectTarget(run.projectId)
  const [settings,active]=yield* Effect.all([liveRead(env,name,'/settings',projectSettings),
    liveRead(env,name,'/deployments',currentDeployment),liveRead(env,name,'/subdomain',projectAddress)],{concurrency:3})
  const version=soleVersion(active)
  if(!version||version===run.previous||!managedProject(settings.result.bindings,env.ACCOUNT_ID,run,artifact))
    return yield* fail('Unable to establish the serving version for this release.')
  const url=env.STUDIO_ORIGIN.replace('https://branchline-studio.','https://'+name+'.')
  return yield* S.decodeUnknownEffect(projectReceipt,strict)({version,artifact,url})
})

export const projectTick=Effect.fn('ci.project.tick')(function*(env:RunnerEnv){
  if(env.ENABLED!=='true')return
  const claim=yield* send(env,{kind:'claim',policy:env.RELEASE_POLICY,deployer:!!env.PROJECT_DEPLOY_TOKEN&&env.PROJECT_DEPLOY_TOKEN!==env.DEPLOY_TOKEN})
  if(claim.status!=='claimed'||!claim.ticket)return
  const run=yield* S.decodeUnknownEffect(projectTicket,strict)(claim.ticket)
  yield* Effect.gen(function*(){
    if(claim.recover){
      const readback=yield* reconcileReceipt(env,run,claim.recover)
      return yield* confirmProject(env,run,readback)
    }
    const built=claim.bundle?{bundle:claim.bundle}:
      yield* rpcData<BuildResult>(()=>env.SLOTS.getByName('project-build-'+run.id).projectBuild(run,!!claim.restore))
    if('error' in built)return yield* fail(built.error)
    if(run.recipe.deploy==='off'){
      const final=yield* send(env,{kind:'pass',id:run.id})
      return yield* requireCI(final.status==='ok'||final.status==='superseded','Studio could not record these checks.')
    }
    // Restored bytes stay in the controller. No project command can read or
    // replace them, and checkout, installation and tests still run freshly.
    const bundle=claim.restore??built.bundle
    if(!bundle)return yield* fail('The build returned no output for Alchemy.')
    if(run.recipe.review){
      if(!claim.bundle){
        const hold=yield* send(env,{kind:'seal',id:run.id,bundle})
        return yield* requireCI(hold.status==='ok','Unable to hold verified output. Check the approval inbox and storage limit.')
      }
      yield* requireCI(yield* inspectSeal(run.recipe.deploy,bundle),'The approved output changed before deployment.')
    }
    const result=yield* rpcData<DeployResult>(()=>env.SLOTS.getByName('project-release-'+run.id).projectDeploy(run,bundle))
    if('error' in result)return yield* fail(result.error)
    if('superseded' in result)return
    yield* confirmProject(env,run,result.receipt)
  }).pipe(Effect.timeout('13 minutes'),Effect.catchCause(cause=>
    send(env,{kind:'stop',id:run.id,reason:messageFor(cause).slice(0,500)}).pipe(Effect.asVoid)))
})
