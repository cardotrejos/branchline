import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import type {CatalogQuery} from '../shared/catalog'
import {strict,type Deployment,type Job,type Project,type Run} from '../shared/model'
import {leaseSeconds,projectJobs,projectMessage,projectStages,projectTarget,projectTicket,
  type Recipe,type ProjectPayload,type ProjectRequest,type ProjectReply,type ProjectSummary,type ProjectReceipt} from '../shared/project-ci'
import {trackStage} from '../shared/timing'
import {check,json,type Env} from './common'
import {Seals,inspectSeal,reviewLifetime} from './seals'
import {Capacity} from './capacity'
import {GithubStudio} from './github'
import {GithubFailure,verifyWebhook} from './github-api'
import {checkoutCredential,currentProject,inspectProject,revoke,sourceProblem} from './project-source'
import {engine} from './refresh'

type Config={
  id:string;revision:string;enabled:boolean;recipe:Recipe;branch:string;name:string;installation:number
  head:string;due:number|null;failures:number;error:string|null;wake:string
  branchWake?:string;branchHead?:string
  version:string|null;url:string|null
}
const now=()=>new Date().toISOString()
const ms=(r:Run)=>Math.max(0,Date.now()-Date.parse(r.startedAt))
const elapsed=(r:Run)=>Math.ceil(ms(r)/1000)
const leaseAge=(r:Run)=>Date.now()-Date.parse(r.leaseAt??r.startedAt)
const waiting=(r:Run)=>r.state==='queued'&&r.review?.state==='waiting'
const unresolved=(r:Run)=>r.intent?.state==='unknown'
const active=(r:Run)=>r.source==='branchline'&&(r.state==='running'||r.state==='queued')
const closed=(j:Job)=>!['running','queued'].includes(j.state)
const pending=(c:Config,r:Run)=>!!(c.wake||c.branchWake&&r.branch===c.recipe.checkBranch)
const nextSweep=()=>Date.now()+15*60_000
// A push can wake only its configured lane. Keep each latest wake until
// its exact ref has been reconciled, even if the other lane is occupied.
const afterRead=(c:Config,branch:boolean,sha:string):Config=>{
  const next=branch?{...c,branchHead:sha,branchWake:''}:{...c,head:sha,wake:''}
  return {...next,failures:0,error:null,due:c.recipe.onPush?(next.wake||next.branchWake?Date.now():nextSweep()):null}
}
const branchRecipe=(c:Config):Recipe=>({...c.recipe,deploy:'off',review:undefined,reuse:undefined,output:''})
const queueLimit=128
const batchSize=8
const idle:ProjectReply={status:'idle'}
const ok:ProjectReply={status:'ok'}
const rejected:ProjectReply={status:'rejected'}
const restored=(run:Run,i:number)=>run.restore?.result==='restored'&&(i===3||i===4)
const passed=(run:Run)=>run.jobs!.slice(0,6).reduce((n,j,i)=>j.state==='passed'&&
  (!j.reused||restored(run,i)&&!!j.producer&&j.producer===run.restore?.producer)?n|1<<i:n,0)

// The same Studio serializes ownership, configuration, jobs and release receipts.
// Config is separate from exports. No token, script body or checkout is stored.
export class ProjectStudio extends GithubStudio {
  private seals:Seals
  private capacity:Capacity
  constructor(ctx:DurableObjectState,env:Env){
    super(ctx,env)
    this.seals=new Seals(ctx.storage.sql)
    this.capacity=new Capacity(ctx.storage.sql,engine)
    this.rows('CREATE TABLE IF NOT EXISTS project_ci(id TEXT PRIMARY KEY,due INTEGER,config TEXT NOT NULL)')
    this.rows('CREATE INDEX IF NOT EXISTS project_ci_due ON project_ci(due)')
    this.rows('CREATE TABLE IF NOT EXISTS ci_runner(id INTEGER PRIMARY KEY CHECK(id=1),at INTEGER,deployer INTEGER)')
  }
  protected override forgetProjectCI(ids:Set<string>){
    for(const id of ids){
      this.seals.forget(id)
      this.capacity.forget(id)
      this.rows('DELETE FROM project_ci WHERE id=?',id)
    }
  }
  private config(id:string):Config|null{
    const row=this.rows<{config:string}>('SELECT config FROM project_ci WHERE id=?',id)[0]
    return row?JSON.parse(row.config):null
  }
  private storeConfig(c:Config,visible=true){
    this.rows('INSERT OR REPLACE INTO project_ci VALUES(?,?,?)',c.id,c.due,JSON.stringify(c))
    if(visible)this.revision=crypto.randomUUID()
  }
  private readiness(){
    const row=this.rows<{at:number;deployer:number}>('SELECT at,deployer FROM ci_runner')[0]
    const runner=!!row&&Date.now()-row.at<5*60_000
    return {runner,deployer:runner&&!!row.deployer}
  }
  private owned(id:string){
    const p=this.snapshot()?.projects.find(p=>p.id===id)
    const app=this.registration()
    return p&&p.source==='github'&&p.owner===app?.owner&&!p.archived&&this.syncStatus().connected&&
      !!this.rows('SELECT 1 FROM github_member WHERE repo=?',Number(id.slice(3))).length?p:null
  }
  protected projectCatalog(local:boolean,query:CatalogQuery,include:boolean){
    if(include&&query.page==='projects'){
      // The index only needs the status. Never send recipes for a project list.
      const rows=this.rows<{id:string;enabled:number}>("SELECT id,json_extract(config,'$.enabled') AS enabled FROM project_ci")
      return this.catalog(local,query,new Map(rows.map(row=>[row.id,row.enabled?'enabled':'paused'] as const)))
    }
    const result=this.catalog(local,query)
    if(!include||result.project?.source!=='github'||result.tab!=='runs')return result
    const id=result.project.id,c=this.config(id)
    const ci:ProjectSummary={available:this.cloud&&!!this.owned(id),connected:!!this.ciApp(),...this.readiness(),
      ...(c?{capacity:this.capacity.summary(id,c.recipe.dailyMinutes,this.nativeRuns())}:{}),
      configured:c?{revision:c.revision,enabled:c.enabled,branch:c.branch,recipe:c.recipe,error:c.error,target:c.url}:null}
    return {...result,ci}
  }
  private stopProject(run:Run,reason:string,cancel=false){
    this.capacity.settle(run,cancel)
    // Once a write is reserved, a missing reply cannot turn into another apply.
    if(run.intent&&['reserved','reconciling'].includes(run.intent.state)&&run.artifact){
      if(run.intent.reads<3){
        this.saveNativeRun({...run,state:'queued',updatedAt:now(),intent:{...run.intent,state:'reconciling'}})
        return
      }
      reason='Delivery is unconfirmed. Recheck Cloudflare before any new release.'
      run={...run,intent:{...run.intent,state:'unknown'}}
    }
    if(run.review){
      // Only an opted-in, verified build interrupted before a write is eligible
      // for a retry. The human decision is always retired.
      if(cancel||run.intent||run.review.state!=='approved'||!this.config(run.projectId)?.recipe.reuse)
        this.seals.clear(run.id)
      if(['waiting','approved'].includes(run.review.state))run={...run,review:{...run.review,state:'superseded'}}
    }
    let marked=!!run.jobs?.some(j=>j.state==='failed')
    const jobs=run.jobs!.map((job):Job=>{
      if(closed(job))return job
      if(marked)return {...job,state:'skipped',detail:'An earlier step stopped the run.'}
      marked=true
      return trackStage(job,{...job,state:cancel?'canceled':'failed',detail:reason},ms(run))
    })
    this.saveNativeRun({...run,state:cancel?'canceled':'failed',jobs,duration:elapsed(run),updatedAt:now()})
  }
  private currentSeal(run:Run,c:Config,policy?:string){
    const r=run.review
    return !!r&&r.policy===policy&&r.studio===this.env.CF_VERSION_METADATA.id&&c.enabled&&
      run.fingerprint===c.revision&&c.head===run.sha&&c.version===r.previous&&r.target===projectTarget(c.id)&&
      c.branch===run.branch&&c.id===run.projectId&&r.mode===c.recipe.deploy&&!!c.recipe.review
  }
  private retire(run:Run,state:'expired'|'superseded'){
    this.stopProject({...run,review:{...run.review!,state}},
      state==='expired'?'Approval expired. Run again for a fresh decision.':'The approved build, policy or destination changed.',true)
  }
  private readonly seal=Effect.fn('ci.seal')({self:this},function*(this:ProjectStudio,run:Run,c:Config,bundle:ProjectPayload){
    const mode=c.recipe.deploy
    if(run.checksOnly||!run.runtime||!c.recipe.review||mode==='off'||passed(run)!==63||run.jobs?.length!==8)return rejected
    const inspection=yield* inspectSeal(mode,bundle)
    if(!inspection)return rejected
    return this.ctx.storage.transactionSync(():ProjectReply=>{
      const fresh=this.nativeRuns().find(r=>r.id===run.id)
      const current=this.config(c.id)
      if(!fresh||!current||fresh.state!=='running'||!fresh.runtime||fresh.review||fresh.intent||
        current.version!==c.version||fresh.fingerprint!==current.revision||current.revision!==c.revision||
        !engine.approval('seal',{eligible:this.allow(current,this.owned(c.id),'publish',true,fresh.branch),
          current:current.head===fresh.sha,fresh:leaseAge(fresh)<14*60_000,sealed:passed(fresh)===63}))return rejected
      const prior=this.releases().find(d=>d.id==='worker-'+c.version&&d.projectId===c.id)
      const priorArtifact=prior&&this.nativeRuns().find(r=>r.id===prior.runId)?.artifact
      const at=now()
      if(fresh.restore?.result==='restored'&&fresh.restore.artifact!==bundle.artifact)return rejected
      const held:Run={...fresh,state:'queued',updatedAt:at,review:{id:crypto.randomUUID(),state:'waiting',
        artifact:bundle.artifact,producer:fresh.restore?.result==='restored'?fresh.restore.producer!:fresh.id,mode,...inspection,policy:fresh.runtime,studio:this.env.CF_VERSION_METADATA.id,
        target:projectTarget(c.id),previous:c.version,createdAt:at,expiresAt:new Date(Date.now()+reviewLifetime).toISOString(),
        ...(priorArtifact?{priorArtifact}:{})}}
      if(fresh.retryOf&&fresh.restore?.result==='restored')this.seals.clear(fresh.retryOf)
      if(!this.seals.put(held,bundle))return rejected
      this.capacity.settle(fresh)
      this.saveNativeRun(held)
      return ok
    })
  })
  private readonly decide=Effect.fn('ci.decide')({self:this},function*(this:ProjectStudio,session:string,
      input:Extract<ProjectRequest,{kind:'decide'}>){
    const p=this.owned(input.projectId),app=this.ciApp()
    check(p&&app,409,'Review project access before deciding.')
    const approving=input.decision==='approve'
    const head=approving?yield* currentProject(this.env,app,p).pipe(Effect.mapError(sourceProblem)):null
    const result=this.ctx.storage.transactionSync(()=>{
      const c=this.config(p.id),run=this.nativeRuns().find(r=>r.id===input.id&&r.projectId===p.id&&r.source==='branchline')
      check(this.activeSession(session)&&this.ciApp()?.id===app.id&&c&&c.revision===input.revision&&
        run?.review&&waiting(run)&&run.review.id===input.review&&run.review.artifact===input.artifact,409,
        'This request changed or already has a decision. Open the latest run.')
      const review=run.review
      const fresh=Date.parse(review.expiresAt)>Date.now()
      const current=this.currentSeal(run,c,run.runtime)&&(!head||head.sha===run.sha&&head.installation===c.installation)
      if(!engine.approval('decide',{eligible:!!this.owned(c.id)&&p.name===c.name&&p.branch===c.branch,
        current,fresh,waiting:true,sealed:this.seals.has(run),reserved:!!run.intent})){
        this.retire(run,fresh?'superseded':'expired')
        if(head&&head.sha!==run.sha&&c.recipe.onPush)this.storeConfig({...c,due:Date.now(),wake:crypto.randomUUID()},false)
        return null
      }
      const at=now()
      const decided:Run={...run,updatedAt:at,review:{...review,state:approving?'approved':'rejected',actor:app.owner,decidedAt:at}}
      if(approving)this.saveNativeRun(decided)
      else this.stopProject(decided,'The owner rejected this deployment.',true)
      return {runId:run.id,attempt:run.attempt}
    })
    check(result,409,'The commit, target or policy changed, or the approval expired. Check the latest run.')
    return json(result,202)
  })
  private pauseProject(c:Config,reason:string|null){
    this.seals.forget(c.id)
    this.storeConfig({...c,revision:crypto.randomUUID(),enabled:false,due:null,error:reason})
    // A write in progress may already be live. Keep its receipt path open.
    for(const run of this.nativeRuns().filter(r=>r.projectId===c.id&&active(r)&&!r.artifact))
      this.stopProject(run,reason??'Paused from the project dashboard.',true)
  }
  private displace(c:Config,branch:string,sha:string,displaced:Run[]){
    if(!displaced.every(r=>engine.projectSupersedes({
      trusted:c.recipe.onPush&&r.fingerprint===c.revision,changed:r.branch!==branch||r.sha!==sha,
      sameRef:r.branch===branch,incomingDefault:branch===c.branch,checksOnly:!!r.checksOnly,reserved:!!r.intent||!!r.artifact
    })))return null
    // Retire leases, approvals and seals in the same transaction that queues
    // the freshly resolved head. An interrupted branch is still owed checks.
    let next=c
    for(const run of displaced){
      this.stopProject(run,'Superseded by the latest commit on '+branch+'.',true)
      if(run.branch!==branch)next={...next,branchHead:'',branchWake:next.branchWake||crypto.randomUUID()}
    }
    return next
  }
  private queueProject(c:Config,sha:string,event:'manual'|'push'|'retry',retryOf?:string,branch=c.branch){
    const checksOnly=branch!==c.branch
    check(!checksOnly||branch===c.recipe.checkBranch,409,'Review the selected branch.')
    const recipe=checksOnly?branchRecipe(c):c.recipe
    const history=this.nativeRuns().filter(r=>r.projectId===c.id&&r.source==='branchline')
    const prior=retryOf?history.find(r=>r.id===retryOf):undefined
    if(retryOf){
      check(prior&&prior.branch===branch&&prior.sha===sha&&prior.fingerprint===c.revision&&['failed','canceled'].includes(prior.state),
        409,'The branch or configuration changed. Start a new run instead.')
      const duplicate=history.find(r=>r.retryOf===retryOf)
      if(duplicate)return duplicate
    }
    check(!history.some(unresolved),409,'Reconcile the previous deployment before scheduling another release.')
    const conflicts=history.filter(r=>active(r)&&(!waiting(r)||!checksOnly))
    const same=conflicts.find(r=>r.branch===branch&&r.sha===sha&&r.fingerprint===c.revision&&!!r.checksOnly===checksOnly)
    if(same)return same
    if(conflicts.length){
      // A retry of main can arrive after a feature has reclaimed the slot.
      // Never hand the caller a different branch's run or interrupt a write.
      const [held]=conflicts
      if(conflicts.length===1&&waiting(held)&&!checksOnly&&held.sha!==sha)
        this.stopProject(held,'A newer commit replaced this request.',true)
      else{
        const next=!checksOnly&&conflicts.every(r=>r.checksOnly)&&this.displace(c,branch,sha,conflicts)
        check(next,409,'Another run is active. Try again after it finishes.')
        c=next
      }
    }
    check(this.nativeRuns().filter(active).length<queueLimit,409,'The build queue is full. Try again shortly.')
    const at=now(),number=prior?.number??this.get('sequence',0)+1
    if(!prior)this.set('sequence',number)
    const name=recipe.deploy==='off'?'Build and test':'Build, test and deploy'
    const run:Run={id:'cloud-'+crypto.randomUUID(),source:'branchline',runner:'cloudflare',executor:'effect',
      projectId:c.id,sha,branch,fingerprint:c.revision,number,...(checksOnly?{checksOnly:true}:{}),event,name,title:'Branchline CI · '+name,
      ...(prior?{retryOf:prior.id}:{}),attempt:(prior?.attempt??0)+1,startedAt:at,updatedAt:at,
      state:'queued',duration:null,jobs:projectJobs(recipe.deploy)}
    this.storeConfig(afterRead(c,checksOnly,sha))
    return this.saveNativeRun(run)
  }
  protected readonly controlProject=Effect.fn('ci.dashboard')({self:this},function*(this:ProjectStudio,
     session:string,origin:string,input:ProjectRequest){
    const id=input.projectId,c=this.config(id)
    if(input.kind==='decide')return yield* this.decide(session,input)
    if(input.kind==='reconcile'){
      return this.ctx.storage.transactionSync(()=>{
        const run=this.nativeRuns().find(r=>r.projectId===id&&r.id===input.id&&r.source==='branchline')
        check(c&&run?.artifact&&run.intent?.state==='unknown'&&this.owned(id)&&this.activeSession(session),409,
          'Only an unconfirmed deployment can be reconciled.')
        const jobs=run.jobs!
        const stage=run.intent.version?7:6
        jobs[stage]={...jobs[stage],state:'running',duration:null,detail:'Rechecking Cloudflare. No deployment will be attempted.'}
        if(stage===6)jobs[7]={...jobs[7],state:'queued',duration:null,detail:undefined}
        this.saveNativeRun({...run,jobs,state:'queued',duration:null,updatedAt:now(),
          intent:{...run.intent,state:'reconciling',reads:0}})
        return json({runId:run.id,attempt:run.attempt},202)
      })
    }
    if(input.kind==='pause'){
      check(c&&c.revision===input.revision,409,'CI settings changed. Refresh this project.')
      this.ctx.storage.transactionSync(()=>this.pauseProject(c,null))
      return json({runId:null,attempt:0})
    }
    const p=this.owned(id)
    check(p,409,'Sync this owned, active GitHub repository first.')
    if(input.kind==='register')return yield* this.registerApp(session,origin,undefined,false,id)
    const app=this.ciApp()
    check(app,409,'Connect the read-only Branchline CI App first.')
    if(input.kind==='inspect'){
      const data=yield* inspectProject(this.env,app,p,input.directory).pipe(Effect.mapError(sourceProblem))
      check(this.activeSession(session)&&this.owned(id),403,'Sign in and check repository access.')
      return json(data)
    }
    check((c?.revision??null)===input.revision,409,'Settings changed. Reopen CI setup.')
    const value=input.kind==='enable'?input.recipe:c?.recipe
    check(value&&(input.kind==='enable'||c?.enabled),409,'Enable this pipeline before running it.')
    if(input.kind==='enable')check(input.publish===(value.deploy==='off'?null:projectTarget(id)),
      409,'Confirm the public Worker before enabling deployments.')
    check(value.checkBranch!==p.branch,409,'The default branch already has a pipeline.')
    const retry=input.kind==='run'&&input.retryOf?this.nativeRuns().find(r=>r.id===input.retryOf&&r.projectId===id):undefined
    const branch=retry?.checksOnly?value.checkBranch:p.branch
    check(branch,409,'The selected branch changed.')
    const readiness=this.readiness()
    check(readiness.runner,503,'The Cloudflare runner has not checked in. Try again shortly.')
    check(retry?.checksOnly||value.deploy==='off'||readiness.deployer,503,'The separate project deployment credential is unavailable.')
    const head=yield* currentProject(this.env,app,p,undefined,branch).pipe(Effect.mapError(sourceProblem))
    const run=this.ctx.storage.transactionSync(()=>{
      const current=this.config(id),project=this.owned(id)
      check(this.activeSession(session)&&project?.branch===p.branch&&project.name===p.name&&this.ciApp()?.id===app.id,
        409,'The session or project changed. Reopen CI setup.')
      check((current?.revision??null)===input.revision,409,'Settings changed. Reopen CI setup.')
      if(input.kind==='enable'){
        check(p.branch===input.branch&&head.sha===input.sha&&head.installation===input.installation,
          409,'The reviewed commit or installation changed. Check access again.')
        check(!this.nativeRuns().some(r=>r.projectId===id&&(active(r)||unresolved(r))),409,'Let the current run finish before editing CI.')
        const fresh:Config={id,recipe:value,enabled:true,head:head.sha,revision:crypto.randomUUID(),wake:'',
          branch:p.branch,name:p.name,installation:head.installation,due:null,failures:0,error:null,
          version:current?.version??null,url:current?.url??null}
        return this.queueProject(fresh,head.sha,'manual')
      }
      check(current?.enabled&&current.installation===head.installation&&p.branch===current.branch&&p.name===current.name,
        409,'Review the new installation or default branch before running.')
      check(branch===current.branch?current.wake===c?.wake&&current.head===c?.head:
        current.branchWake===c?.branchWake&&current.branchHead===c?.branchHead,
        409,'The branch changed while checking its head. Try again.')
      return this.queueProject(current,head.sha,input.retryOf?'retry':'manual',input.retryOf,branch)
    })
    return json({runId:run.id,attempt:run.attempt},202)
  })

  protected readonly ciHook=Effect.fn('ci.hook')({self:this},function*(this:ProjectStudio,req:Request){
    const app=this.ciApp()
    check(app,404,'CI is unavailable.')
    const event=yield* verifyWebhook(this.env,app,req)
    this.ctx.storage.transactionSync(()=>{
      const install=event.installation
      if(!install||install.app_id!==undefined&&install.app_id!==app.id)return
      this.rows('DELETE FROM github_delivery WHERE at<?',Date.now()-7*86_400_000)
      if(!this.rows('INSERT OR IGNORE INTO github_delivery VALUES(?,?) RETURNING id','ci:'+event.delivery,Date.now()).length)return
      if(event.event==='push'&&event.repository&&!event.deleted&&event.after&&/^[0-9a-f]{40}$/.test(event.after)&&!/^0+$/.test(event.after)){
        const id='gh-'+event.repository.id,c=this.config(id)
        const checks=!!c?.recipe.checkBranch&&event.ref==='refs/heads/'+c.recipe.checkBranch
        if(c&&engine.projectCI('push',{owned:!!this.owned(id)&&event.repository.owner.id===app.account,enabled:c.enabled,
          pushes:c.recipe.onPush,checks,matches:c.installation===install.id&&(checks||event.ref==='refs/heads/'+c.branch)})){
          const due=c.wake&&c.due?Math.min(c.due,Date.now()):Date.now()
          this.storeConfig({...c,due,...(checks?{branchWake:event.delivery}:{wake:event.delivery}),failures:0},false)
        }
      }else if(install.account?.id===app.account){
        const removed=event.event==='installation'&&['deleted','suspend'].includes(event.action??'')
        if(!removed&&event.event!=='installation_repositories')return
        const repos=new Set(event.repositories_removed?.map(r=>'gh-'+r.id))
        for(const {id} of this.rows<{id:string}>('SELECT id FROM project_ci')){
          const c=this.config(id)!
          if(c.enabled&&c.installation===install.id&&(removed||repos.has(id)))
            this.pauseProject(c,'GitHub removed CI access. Reconnect this project to resume.')
        }
      }
    })
    return json({accepted:true},202)
  })

  private allow(c:Config,p:Project|null,op:'checkout'|'publish',selected:boolean,branch=c.branch){
    const checks=branch!==c.branch
    return engine.projectCI(op,{owned:!!p,enabled:c.enabled,matches:c.branch===p?.branch&&c.name===p?.name&&(!checks||branch===c.recipe.checkBranch),
      selected,checks,publish:c.recipe.deploy!=='off'&&this.readiness().deployer})
  }
  // Read pending pushes for the bounded active queue in one query. Even a
  // full queue has room to replace an obsolete ticket in its own slot.
  private pendingBuilds(history:Run[]){
    const builds=new Map(history.filter(r=>active(r)&&!r.intent&&!r.artifact&&!waiting(r)).map(r=>[r.projectId,r]))
    const heads=new Map<string,Config>()
    if(!builds.size)return heads
    const rows=this.rows<{id:string;config:string}>(`SELECT id,config FROM project_ci
      WHERE id IN (SELECT value FROM json_each(?)) AND
      (json_extract(config,'$.wake')<>'' OR json_extract(config,'$.branchWake')<>'')
      ORDER BY (json_extract(config,'$.wake')=''),due,id`,JSON.stringify([...builds.keys()]))
    for(const {id,config} of rows){
      const c:Config=JSON.parse(config)
      if(pending(c,builds.get(id)!))heads.set(id,c)
    }
    return heads
  }
  private readyQueue(history:Run[]){
    const pending=this.pendingBuilds(history)
    return history.filter(r=>!!r.intent||!pending.has(r.projectId))
  }
  private reconciling=false
  private readonly reconcileBatch=Effect.fn('ci.batch')({self:this},function*(this:ProjectStudio){
    if(this.reconciling)return
    const history=this.nativeRuns()
    const busy=new Set(history.filter(r=>active(r)&&!waiting(r)||unresolved(r)).map(r=>r.projectId))
    const replacements=[...this.pendingBuilds(history).values()].filter(c=>c.due!==null&&c.due<=Date.now()).slice(0,batchSize)
    const slots=Math.min(batchSize-replacements.length,queueLimit-history.filter(active).length)
    const fresh=slots<=0?[]:this.rows<{id:string}>(
      "SELECT id FROM project_ci WHERE due<=? ORDER BY (json_extract(config,'$.wake')=''),(coalesce(json_extract(config,'$.branchWake'),'')=''),due,id LIMIT ?",
      Date.now(),slots+busy.size).filter(row=>!busy.has(row.id)).slice(0,slots)
    const due=[...replacements,...fresh]
    if(!due.length)return
    this.reconciling=true
    yield* Effect.forEach(due,({id})=>Effect.suspend(()=>{
      const c=this.config(id)
      return c&&c.due!==null&&c.due<=Date.now()?this.reconcileProject(c):Effect.void
    }),{concurrency:4,discard:true}).pipe(Effect.ensuring(Effect.sync(()=>{this.reconciling=false})))
  })
  // A delivery merely wakes a reconciliation. During a slow GitHub read
  // another delivery or a dashboard edit can supersede this exact wakeup.
  private readonly reconcileProject=Effect.fn('ci.reconcile')({self:this},function*(this:ProjectStudio,c:Config){
    const p=this.owned(c.id),app=this.ciApp()
    if(!p||!app||!c.enabled||p.branch!==c.branch||p.name!==c.name){
      this.ctx.storage.transactionSync(()=>this.pauseProject(c,'Review repository access and the default branch to resume.'))
      return
    }
    const before=this.nativeRuns().filter(r=>r.projectId===c.id&&active(r))
    const branch=!c.wake&&c.branchWake&&c.recipe.checkBranch||c.branch
    const checks=branch!==c.branch
    const head=yield* currentProject(this.env,app,p,undefined,branch).pipe(Effect.timeout('20 seconds'),
      Effect.match({onFailure:e=>e instanceof GithubFailure?e:new GithubFailure('Project head timeout'),onSuccess:v=>v}))
    this.ctx.storage.transactionSync(()=>{
      const current=this.config(c.id)
      if(!current||current.revision!==c.revision||current.wake!==c.wake||current.branchWake!==c.branchWake||
        current.due!==c.due||current.head!==c.head||current.branchHead!==c.branchHead||current.version!==c.version||
        this.ciApp()?.id!==app.id)return
      const history=this.nativeRuns()
      const work=history.filter(active)
      const local=work.filter(r=>r.projectId===c.id)
      if(local.some(r=>r.intent||r.artifact||!before.some(old=>old.id===r.id))||
        history.some(r=>r.projectId===c.id&&unresolved(r)))return
      if(head instanceof GithubFailure){
        if(checks&&head.operation==='Project head'&&head.status===404&&!head.minimum){
          this.storeConfig({...c,branchHead:'',branchWake:'',due:nextSweep(),error:'The selected branch is unavailable. The default pipeline remains active.'})
          return
        }
        const failures=c.failures+1
        const delay=engine.githubRetry(failures,head.minimum)
        const error=sourceProblem(head).message
        if(!delay||head.status===409||head.status===404&&!head.minimum)this.pauseProject(c,error)
        else this.storeConfig({...c,error,failures,due:Date.now()+delay*1000})
        return
      }
      if(!this.allow(c,this.owned(c.id),'checkout',head.installation===c.installation,branch)){
        this.pauseProject(c,'Check the CI installation and default branch to resume.')
        return
      }
      const seen=head.sha===(checks?c.branchHead:c.head)
      if(engine.release('claim',{trusted:true,current:true,active:false,seen})!=='build'){
        this.storeConfig(afterRead(c,checks,head.sha),!!c.error)
        return
      }
      const displaced=local.filter(r=>!checks||!waiting(r))
      if(!displaced.length&&work.length>=queueLimit)return
      const next=this.displace(c,branch,head.sha,displaced)
      if(!next)return
      this.queueProject(next,head.sha,'push',undefined,branch)
    })
  })
  private readonly restoreOutput=Effect.fn('ci.restoreOutput')({self:this},function*(this:ProjectStudio,
      run:Run,c:Config,policy?:string){
    const begin=Date.now()
    const history=this.nativeRuns()
    const prior=history.find(r=>r.id===run.retryOf)
    const review=prior?.review
    const miss=(result:NonNullable<Run['restore']>['result'])=>({id:run.id,
      evidence:{result,bytes:0,validationMs:Math.max(0,Date.now()-begin)},bundle:undefined})
    if(!prior||!review||prior.state!=='failed'||prior.intent||prior.artifact||review.state!=='superseded')
      return miss('unavailable')
    const producer=history.find(r=>r.id===review.producer&&r.projectId===c.id&&r.sha===run.sha)
    if(!producer||!policy||!this.currentSeal(prior,c,policy)||run.fingerprint!==prior.fingerprint||
      prior.branch!==run.branch||prior.sha!==run.sha||producer.fingerprint!==run.fingerprint||
      producer.review?.artifact!==review.artifact||producer.runtime!==policy)return miss('inputs changed')
    if(Date.parse(review.expiresAt)<=Date.now())return miss('expired')
    const bundle=this.seals.read(prior)
    if(!bundle)return miss('unavailable')
    const valid=yield* inspectSeal(c.recipe.deploy,bundle)
    if(!valid||valid.files!==review.files||valid.bytes!==review.bytes)return miss('invalid')
    if(!engine.approval('restore',{eligible:!!c.recipe.reuse&&!!c.recipe.review&&!run.checksOnly,
      current:this.currentSeal(prior,c,policy),fresh:Date.parse(review.expiresAt)>Date.now(),
      sealed:this.seals.has(prior)&&passed(prior)===63,reserved:!!prior.intent}))return miss('inputs changed')
    return {id:run.id,evidence:{result:'restored' as const,producer:producer.id,attempt:producer.attempt,
      artifact:bundle.artifact,bytes:valid.bytes,validationMs:Math.max(0,Date.now()-begin)},bundle}
  })
  private readonly claimProject=Effect.fn('ci.claim')({self:this},function*(this:ProjectStudio,deployer:boolean,policy?:string){
    const prior=this.readiness()
    this.rows('INSERT OR REPLACE INTO ci_runner VALUES(1,?,?)',Date.now(),Number(deployer))
    if(!prior.runner||prior.deployer!==deployer)this.revision=crypto.randomUUID()
    this.ctx.storage.transactionSync(()=>{
      this.seals.expire()
      for(const held of this.nativeRuns().filter(r=>r.source==='branchline'&&r.state==='queued'&&
        (r.review?.state==='waiting'||r.review?.state==='approved'))){
        if(Date.parse(held.review!.expiresAt)<=Date.now())this.retire(held,'expired')
        else if(policy&&held.review!.policy!==policy||held.review!.studio!==this.env.CF_VERSION_METADATA.id)
          this.retire(held,'superseded')
      }
    })
    if(!this.ciApp())return idle
    const running=this.nativeRuns().find(r=>r.source==='branchline'&&r.state==='running')
    // The builder reports each result directly. If the controller disappeared
    // before sending stop, an accepted failure is already conclusive. Never
    // infer success or settle a reserved deployment from a progress report.
    if(running&&!running.intent&&!running.artifact&&running.jobs?.some(job=>job.state==='failed')){
      this.ctx.storage.transactionSync(()=>this.stopProject(running,'A required project check failed.'))
    }else if(running&&leaseAge(running)>=leaseSeconds*1000){
      this.ctx.storage.transactionSync(()=>this.stopProject(running,'Cloud runner lease expired. Review the target before retrying.'))
    }
    yield* this.reconcileBatch()
    const candidate=this.capacity.next(this.readyQueue(this.nativeRuns().filter(active)),policy)
    const config=candidate?.retryOf&&!candidate.review?this.config(candidate.projectId):undefined
    const reuse=candidate&&candidate.state==='queued'&&config?.recipe.reuse&&policy?
      yield* this.restoreOutput(candidate,config,policy):undefined
    return this.ctx.storage.transactionSync(():ProjectReply=>{
      const history=this.nativeRuns().filter(active)
      if(history.some(r=>r.state==='running'))return idle
      const run=this.capacity.next(this.readyQueue(history),policy)
      if(!run)return idle
      const c=this.config(run.projectId),p=this.owned(run.projectId)
      const recover=run.intent?.state==='reconciling'?run.artifact:undefined
      if(!c||!p||!recover&&(run.fingerprint!==c.revision||!this.allow(c,p,'checkout',true,run.branch))){
        this.stopProject(run,'Repository access or settings changed.',true)
        return idle
      }
      const recipe=run.checksOnly?branchRecipe(c):c.recipe
      if(recipe.review&&!policy)return idle
      if(recipe.deploy!=='off'&&!deployer){
        this.stopProject(run,'The project deployment credential is unavailable.')
        return idle
      }
      const ticket={id:run.id,sha:run.sha,owner:p.owner,name:p.name,branch:run.branch,projectId:p.id,
        revision:c.revision,recipe,previous:run.checksOnly?null:c.version}
      if(!S.is(projectTicket)(ticket)){
        this.stopProject(run,'Check the project name and pipeline settings.')
        return idle
      }
      const at=now()
      if(recover&&run.intent){
        if(run.intent.previous!==c.version||!policy)return idle
        this.saveNativeRun({...run,state:'running',leaseAt:at,updatedAt:at,
          intent:{...run.intent,reads:run.intent.reads+1}})
        return {status:'claimed',ticket,recover}
      }
      if(run.review){
        const bundle=run.review.state==='approved'&&this.currentSeal(run,c,policy)?this.seals.read(run):null
        if(!bundle){this.retire(run,'superseded');return idle}
        if(!this.capacity.reserve(run,recipe.dailyMinutes))return idle
        this.saveNativeRun({...run,state:'running',leaseAt:at,updatedAt:at})
        return {status:'claimed',ticket,bundle}
      }
      if(!this.capacity.reserve(run,recipe.dailyMinutes))return idle
      const selection=reuse?.id===run.id?reuse:undefined
      this.saveNativeRun({...run,state:'running',queuedAt:run.startedAt,startedAt:at,updatedAt:at,runtime:policy,
        ...(selection?{restore:selection.evidence}:{})})
      return {status:'claimed',ticket,...(selection?.bundle?{restore:selection.bundle}:{})}
    })
  })
  private projectStep(run:Run,c:Config,job:Job):ProjectReply{
    const stages=projectStages(run.checksOnly?'off':c.recipe.deploy)
    const i=stages.findIndex(name=>name===job.name)
    const jobs=run.jobs!
    if(i<0||i>=6||!jobs[i]||closed(jobs[i])||job.reused||jobs[i].name!==job.name||
      !['running','passed','failed'].includes(job.state))return rejected
    if(job.state==='running'){
      if(jobs[i].state!=='queued'||!(engine.ready('project',32,passed(run),0)&1<<i))return rejected
    }else if(jobs[i].state!=='running'||i===0&&job.state==='passed'&&this.get<string>('ciGrantRun','')!==run.id)return rejected
    jobs[i]=restored(run,i)&&job.state==='passed'?
      {...job,reused:true,producer:run.restore!.producer,duration:0,timing:undefined}:
      trackStage(jobs[i],job,ms(run))
    this.saveNativeRun({...run,updatedAt:now()})
    return ok
  }
  private recordProject(run:Run,c:Config,receipt:ProjectReceipt):ProjectReply{
    const {artifact,version,url}=receipt
    const verified=!run.checksOnly&&run.branch===c.branch&&!!run.artifact&&artifact===run.artifact&&version!==c.version&&
      url.startsWith('https://'+projectTarget(c.id)+'.')&&run.jobs?.[6]?.detail==='Alchemy deployed Worker version '+version+'.'&&
      run.jobs?.[7]?.state==='running'
    if(engine.release('record',{trusted:c.recipe.deploy!=='off',current:true,active:true,verified},passed(run))!=='record')
      return rejected
    const at=now()
    const jobs=run.jobs!
    jobs[7]=trackStage(jobs[7],{...jobs[7],state:'passed',detail:'Verified target, commit, digest and 100% traffic.'},ms(run))
    const release:Deployment={id:'worker-'+version,projectId:c.id,runId:run.id,createdAt:at,updatedAt:at,environment:'Production',
      actor:'Branchline CI',state:'passed',branch:run.branch,sha:run.sha,deployer:'alchemy',url}
    this.capacity.settle(run)
    this.saveNativeRun({...run,state:'passed',jobs,duration:elapsed(run),updatedAt:at,
      ...(run.intent?{intent:{...run.intent,state:'verified' as const,version}}:{})})
    this.saveRelease(release)
    this.storeConfig({...c,version,url})
    return {status:'recorded'}
  }
  private readonly authorizeProject=Effect.fn('ci.authorize')({self:this},function*(this:ProjectStudio,
      run:Run,c:Config,artifact?:string,complete=false){
    const p=this.owned(c.id),app=this.ciApp()
    if(!p||!app||!this.allow(c,p,artifact?'publish':'checkout',true,run.branch)||run.artifact||
      (complete&&((c.recipe.deploy!=='off'&&!run.checksOnly)||run.jobs?.length!==6))||
      (artifact||complete?passed(run)!==63:run.jobs?.[0].state!=='running'))return rejected
    // Just one checkout grant may leave Studio for a run. If a pause or
    // another claim wins while GitHub is responding, retire the unused grant.
    const granted=()=>this.get<string>('ciGrantRun','')===run.id
    if(!artifact&&!complete&&granted())return rejected
    const head=yield* currentProject(this.env,app,p,undefined,run.branch)
    let handedOff=false
    const credential=!artifact&&!complete&&head.installation===c.installation&&head.sha===run.sha?
      yield* Effect.acquireRelease(checkoutCredential(this.env,app,p,head.installation),
        token=>handedOff?Effect.void:revoke(this.env,token)):undefined
    const result=this.ctx.storage.transactionSync(():ProjectReply=>{
      const fresh=this.nativeRuns().find(r=>r.id===run.id)
      const current=this.config(c.id)
      if(!current||!fresh||fresh.state!=='running'||fresh.artifact||fresh.fingerprint!==current.revision||
        !this.allow(current,this.owned(c.id),artifact?'publish':'checkout',head.installation===current.installation,run.branch))return rejected
      if(head.sha!==run.sha){
        this.stopProject(fresh,'A newer commit reached '+run.branch+'.',true)
        if(current.recipe.onPush)this.storeConfig({...current,due:Date.now(),...(fresh.checksOnly?{branchWake:crypto.randomUUID()}:{wake:crypto.randomUUID()})},false)
        return {status:'superseded'}
      }
      if(complete){
        if(passed(fresh)!==63||fresh.jobs?.length!==6||ms(fresh)>14*60_000)return rejected
        this.capacity.settle(fresh)
        this.saveNativeRun({...fresh,state:'passed',duration:elapsed(fresh),updatedAt:now()})
        return ok
      }
      if(credential){
        if(granted()||fresh.jobs?.[0].state!=='running')return rejected
        this.set('ciGrantRun',run.id)
        return {status:'ok',credential}
      }
      if(current.recipe.review){
        const review=fresh.review
        if(!review||!engine.approval('reserve',{eligible:review.artifact===artifact&&!!review.actor&&!!review.decidedAt,
          current:this.currentSeal(fresh,current,fresh.runtime),fresh:Date.parse(review.expiresAt)>Date.now(),
          sealed:this.seals.has(fresh),approved:review.state==='approved',reserved:!!fresh.intent}))return rejected
      }
      if(!artifact||engine.release('promote',{trusted:true,current:true,active:leaseAge(fresh)<14*60_000,verified:true},
        passed(fresh))!=='promote')return rejected
      const stage=fresh.jobs![6]
      fresh.jobs![6]=trackStage(stage,{...stage,state:'running'},ms(fresh))
      this.seals.clear(fresh.id)
      this.saveNativeRun({...fresh,artifact,updatedAt:now(),
        ...(fresh.review?{review:{...fresh.review,state:'consumed' as const}}:{}),
        intent:{state:'reserved',previous:current.version,at:now(),reads:0,policy:fresh.runtime}})
      return ok
    })
    handedOff=!!result.credential
    return result
  },Effect.scoped)
  protected readonly receiveProject=Effect.fn('studio.projectPipeline')({self:this},function*(this:ProjectStudio,input:unknown){
    const message=yield* S.decodeUnknownEffect(projectMessage,strict)(input)
    if(message.kind==='claim')return yield* this.claimProject(message.deployer,message.policy)
    const run=this.nativeRuns().find(r=>r.id===message.id&&r.source==='branchline')
    if(!run||!run.jobs)return rejected
    const c=this.config(run.projectId)
    if(!c)return rejected
    if(message.kind==='lease'){
      if(run.state==='running'&&!run.intent&&!run.artifact&&pending(c,run)&&c.due!==null&&c.due<=Date.now())
        yield* this.reconcileProject(c)
      const fresh=this.nativeRuns().find(r=>r.id===run.id)
      if(fresh?.state==='canceled')return {status:'superseded'} as const
      return fresh?.state==='running'&&!fresh.intent&&!fresh.artifact&&c.enabled&&fresh.fingerprint===c.revision?ok:rejected
    }
    if(message.kind==='receipt'&&run.state==='passed'&&this.releases().some(d=>d.runId===run.id&&
      d.id==='worker-'+message.receipt.version&&d.url===message.receipt.url)&&message.receipt.artifact===run.artifact)
      return {status:'recorded'} as const
    if(run.state!=='running')return rejected
    if(message.kind==='seal')return yield* this.seal(run,c,message.bundle)
    if(message.kind==='checkout'||message.kind==='promote'||message.kind==='pass'){
      return yield* this.authorizeProject(run,c,message.kind==='promote'?message.artifact:undefined,message.kind==='pass').pipe(
        Effect.catchIf(e=>e instanceof GithubFailure,e=>Effect.sync(()=>{
          const fresh=this.nativeRuns().find(r=>r.id===run.id)
          if(fresh?.state==='running')this.ctx.storage.transactionSync(()=>this.stopProject(fresh,sourceProblem(e).message))
          return rejected
        })))
    }
    return this.ctx.storage.transactionSync(():ProjectReply=>{
      if(message.kind==='stop'){this.stopProject(run,message.reason);return ok}
      if(message.kind==='verify'){
        if(run.intent?.version===message.version&&run.jobs?.[7]?.state==='running')return ok
        if(!run.artifact||run.jobs?.[6]?.state!=='running'||run.jobs[7]?.state!=='queued')return rejected
        run.jobs[6]=trackStage(run.jobs[6],{...run.jobs[6],state:'passed',
          detail:'Alchemy deployed Worker version '+message.version+'.'},ms(run))
        run.jobs[7]=trackStage(run.jobs[7],{...run.jobs[7],state:'running'},ms(run))
        this.saveNativeRun({...run,updatedAt:now(),...(run.intent?{intent:{...run.intent,version:message.version}}:{})})
        return ok
      }
      if(message.kind==='receipt')return this.recordProject(run,c,message.receipt)
      if(!c.enabled||run.fingerprint!==c.revision||!this.owned(c.id))return rejected
      if(message.kind==='step')return this.projectStep(run,c,message.job)
      return rejected
    })
  })
}
