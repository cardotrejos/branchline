import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {ProjectStudio} from './project-ci'
import {check} from './common'
import {engine} from './refresh'
import {trackStage} from '../shared/timing'
import {strict,type Job,type Project,type Run} from '../shared/model'
import {checkBranch,checkedMask,isSelf,pipelineMessage,pipelineName,production,queuedJobs,releaseMarker,
  repository,selfId,stages,type Source,type ResponseForCI} from '../shared/pipeline'

const closed=(job:Job)=>job.state==='passed'||job.state==='failed'||job.state==='skipped'
const now=()=>new Date().toISOString()
const offset=(run:Run)=>Math.max(0,Date.now()-Date.parse(run.startedAt))
const elapsed=(run:Run)=>Math.ceil(offset(run)/1000)
const leased=(run:Run)=>run.projectId===selfId&&run.runner==='cloudflare'&&(run.state==='queued'||run.state==='running')
const stuck=(run:Run)=>Date.now()-Date.parse(run.startedAt)>16*60_000

// Studio is the durable single writer. The separate runner can restart and the
// Studio itself can be replaced between the deploy and the receipt.
export class PipelineStudio extends ProjectStudio {
  protected latestPipeline(){return this.nativeRuns().find(r=>r.projectId===selfId&&r.runner==='cloudflare'&&r.branch===production)}
  protected enqueuePipeline(sha:string,retryOf?:string){
    const history=this.nativeRuns()
    const active=history.find(r=>leased(r)&&r.branch===production)
    if(active)return active
    const previous=retryOf?history.find(r=>r.id===retryOf&&r.projectId===selfId&&r.runner==='cloudflare'&&r.branch===production):undefined
    if(retryOf){
      check(previous?.sha===sha,409,'The production branch changed. Start a new run.')
      const duplicate=history.find(r=>r.retryOf===retryOf)
      if(duplicate)return duplicate
    }
    return this.newPipeline(sha,'queued',previous)
  }
  protected enqueueChecks(branch:string,sha:string,retryOf?:string,comparePreview=false){
    check(S.is(checkBranch)(branch),400,'Select a feature branch.')
    const history=this.nativeRuns().filter(r=>r.projectId===selfId&&r.runner==='cloudflare'&&r.branch!==production)
    const previous=retryOf?history.find(r=>r.id===retryOf&&r.branch===branch&&r.sha===sha):undefined
    check(!retryOf||(previous&&['failed','canceled'].includes(previous.state)),409,'Retry the current branch head only.')
    const duplicate=history.find(r=>r.branch===branch&&r.sha===sha&&(!retryOf||r.retryOf===retryOf||leased(r)))
    if(duplicate)return duplicate
    for(const other of history.filter(r=>r.branch===branch&&r.state==='queued'))
      this.stop(other,'A newer request replaced these branch checks.',true)
    check(this.nativeRuns().filter(r=>leased(r)&&r.branch!==production).length<12,409,'Branch check queue is full.')
    return this.newPipeline(sha,'queued',previous,branch,undefined,previous?.comparePreview??comparePreview)
  }
  private newPipeline(sha:string,state:'queued'|'running',previous?:Run,branch:string=production,runtime?:string,comparePreview=false){
    const at=now(),checks=branch!==production,name=checks?'Branch checks':pipelineName
    const number=previous?.number??this.get('sequence',0)+1
    const run:Run={id:'cloud-'+crypto.randomUUID(),projectId:selfId,runner:'cloudflare',source:'artifacts',
      name,title:name,branch,...(runtime?{runtime}:{}),executor:'effect',sha,state,number,
      ...(checks?{checksOnly:true}:{}),...(checks&&comparePreview?{comparePreview:true}:{}),event:previous?'retry':checks?'branch':state==='queued'?'manual':'push',attempt:(previous?.attempt??0)+1,
      ...(previous?{retryOf:previous.id}:{}),duration:null,startedAt:at,updatedAt:at,jobs:checks?queuedJobs().slice(0,8):queuedJobs()}
    if(!previous)this.set('sequence',number)
    return this.saveNativeRun(run)
  }
  private stop(run:Run,reason:string,superseded=false){
    let marked=!!run.jobs?.some(j=>j.state==='failed')
    const jobs=run.jobs!.map((job):Job=>{
      if(closed(job))return job
      if(!marked){
        marked=true
        return trackStage(job,{...job,state:superseded?'canceled':'failed',detail:reason},offset(run))
      }
      return {...job,state:'skipped',detail:'An earlier step stopped the release.'}
    })
    this.saveNativeRun({...run,jobs,state:superseded?'canceled':'failed',duration:elapsed(run),updatedAt:now()})
  }
  private served(run:Run){
    return !!run.artifact&&this.env.BRANCHLINE_RELEASE===releaseMarker(run)&&
      this.env.BRANCHLINE_BUNDLE_SHA256===run.artifact&&!!this.env.REPOS
  }
  private recordCloud(run:Run,version:string):ResponseForCI{
    if(version!==this.env.CF_VERSION_METADATA.id||!this.served(run))return {status:'waiting'}
    const decision=engine.release('record',{trusted:true,current:true,active:leased(run),verified:true},checkedMask(run))
    if(decision!=='record')return {status:'rejected'}
    const jobs=run.jobs!.map((j,i):Job=>i<8?j:trackStage(j,{...j,state:'passed',detail:i===8?
      'Alchemy deployed version '+version+'.':'Verified private access, serving version, commit and bundle digest.'},offset(run)))
    this.saveNativeRun({...run,jobs,updatedAt:now(),state:'passed',duration:elapsed(run)})
    this.recordRelease(version,run.id,'alchemy')
    return {status:'recorded'}
  }
  private claim(source:Source,runtime?:string):ResponseForCI{
    const entries=this.nativeProjects()
    const prior=entries.find(p=>p.id===selfId)
    check(!prior?.repositoryId||prior.repositoryId===source.id,409,'Production repository identity changed.')
    check(!entries.some(p=>p.id==='cf-'+source.id),409,'Repository already connected.')
    const pending=this.nativeRuns().filter(leased)
    const running=pending.find(r=>r.state==='running')
    if(running){
      if(!stuck(running))return {status:'idle'}
      this.stop(running,'The runner stopped reporting. Check the serving version before retrying.')
    }
    if(!prior||!isSelf(prior)||prior.head!==source.sha){
      const project:Project={id:selfId,repositoryId:source.id,name:repository,source:'artifacts',owner:'cloudflare',
        private:true,archived:false,fork:false,language:'Blood',updatedAt:now(),head:source.sha,branch:production}
      this.set('repos',[project,...entries.filter(p=>p.id!==selfId)])
    }
    const queued=pending.find(r=>r.state==='queued'&&r.branch===production)
    if(queued&&queued.sha!==source.sha)this.stop(queued,'A newer commit is available.',true)
    const latest=this.latestPipeline()
    const manual=queued?.sha===source.sha
    if(engine.release('claim',{trusted:true,current:true,active:false,seen:latest?.sha===source.sha,manual})!=='build')
      return {status:'idle'}
    const run=manual?this.saveNativeRun({...queued!,runtime,state:'running',queuedAt:queued!.startedAt,startedAt:now(),updatedAt:now()}):
      this.newPipeline(source.sha,'running',undefined,production,runtime)
    return {status:'claimed',ticket:{id:run.id,sha:run.sha}}
  }
  private claimChecks(runtime?:string):ResponseForCI{
    const pending=this.nativeRuns().filter(leased)
    const run=pending.findLast(r=>r.branch!==production&&r.state==='queued'&&(!r.comparePreview||!!runtime))
    if(!run||engine.release('claim',{checks:true,trusted:S.is(checkBranch)(run.branch),manual:true,current:true,
      active:pending.some(r=>r.state==='running'||r.branch===production)})!=='build')return {status:'idle'}
    this.saveNativeRun({...run,runtime,state:'running',queuedAt:run.startedAt,startedAt:now(),updatedAt:now()})
    return {status:'claimed',ticket:{id:run.id,sha:run.sha,branch:run.branch,...(run.comparePreview?{comparePreview:true}:{})}}
  }
  protected readonly receivePipeline=Effect.fn('studio.pipeline')({self:this},function*(this:PipelineStudio,input:unknown){
    const message=yield* S.decodeUnknownEffect(pipelineMessage,strict)(input)
    return this.ctx.storage.transactionSync(():ResponseForCI=>{
      if(message.kind==='claim')return this.claim(message.source,message.policy)
      if(message.kind==='claimChecks')return this.claimChecks(message.policy)
      const run=this.nativeRuns().find(r=>r.id===message.id&&r.projectId===selfId&&r.runner==='cloudflare')
      const checks=run?.branch!==production
      if(checks&&(message.kind==='promote'||message.kind==='receipt'))return {status:'rejected'}
      if(message.kind==='finishChecks'&&checks&&run?.state==='passed'&&run.sha===message.sha)return {status:'ok'}
      if(message.kind==='receipt'&&run?.state==='passed'&&this.releases().some(d=>
        d.runId===run.id&&d.id==='worker-'+message.version))return {status:'recorded'}
      if(!run||run.state!=='running'||!run.jobs)return {status:'rejected'}
      if(message.kind==='stop'){
        this.stop(run,message.reason)
        return {status:'ok'}
      }
      if(message.kind==='finishChecks'){
        const action=engine.release('finish',{checks,trusted:S.is(checkBranch)(run.branch),current:run.sha===message.sha,
          active:!stuck(run),verified:!run.artifact&&(!run.comparePreview||!!run.jobs[6]?.preview?.trial)},checkedMask(run,true))
        if(action==='supersede'){
          this.stop(run,'A newer branch head superseded these checks.',true)
          return {status:'superseded'}
        }
        if(action!=='checked')return {status:'rejected'}
        this.saveNativeRun({...run,updatedAt:now(),state:'passed',duration:elapsed(run)})
        return {status:'ok'}
      }
      if(message.kind==='receipt')return this.recordCloud(run,message.version)
      if(message.kind==='promote'){
        const project=this.nativeProjects().find(p=>p.id===selfId)
        const decision=engine.release('promote',{trusted:!!project&&isSelf(project)&&project.repositoryId===message.source.id,
          current:run.sha===message.source.sha,active:!stuck(run),verified:!run.artifact},checkedMask(run))
        if(decision==='supersede'){
          this.stop(run,'A newer commit reached main before deployment.',true)
          return {status:'superseded'}
        }
        if(decision!=='promote')return {status:'rejected'}
        this.saveNativeRun({...run,artifact:message.artifact,updatedAt:now()})
        return {status:'ok'}
      }
      const job=message.job
      const i=stages.findIndex(name=>name===job.name)
      if(i<0||i>=run.jobs.length||i>=8&&!run.artifact||closed(run.jobs[i])||
        !['running','passed','failed','skipped'].includes(job.state))return {status:'rejected'}
      run.jobs[i]=trackStage(run.jobs[i],job,offset(run))
      this.saveNativeRun({...run,updatedAt:now()})
      return {status:'ok'}
    })
  })
}
