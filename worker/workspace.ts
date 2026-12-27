import * as Arr from 'effect/Array'
import type {Archive,Dashboard,Snapshot,Deployment,Project,Run,NativeThread,Pull,Issue} from '../shared/model'
import {checkArchive,emptySnapshot,byStart,recentFirst} from '../shared/model'
import {dailyIndex,periodStats,ranges} from '../shared/activity'
import {overviewFor,overviewIndex,type OverviewQuery} from '../shared/overview'
import {check} from './common'
import {catalogFor,catalogIndex,searchFor} from './catalog'
import type {CatalogQuery,Enrollment} from '../shared/catalog'
import {Imports,engine} from './refresh'
import {checkedMask,isSelf,releaseMarker,selfId,stages} from '../shared/pipeline'
import {sameRecords} from './segments'

const asOfFor=(source:Snapshot,newest:Run|undefined)=>
  newest&&Date.parse(newest.startedAt)>Date.parse(source.syncedAt)?newest.startedAt:source.syncedAt

export class Workspace extends Imports {
  protected archive():Archive{
    const imported=this.snapshot(),projects=this.nativeProjects()
    const current=new Set([...projects,...imported?.projects??[]].map(p=>p.id))
    const pins=this.get<string[]|null>('pins',null)?.filter(id=>current.has(id))??null
    return {format:'branchline-studio-v1',savedAt:new Date().toISOString(),imported,projects,pins,
      sequence:this.get('sequence',0),runs:this.nativeRuns().filter(r=>current.has(r.projectId)),releases:this.releases().filter(r=>current.has(r.projectId)),
      threads:this.threads(),pulls:this.get<Pull[]>('pulls',[]),issues:this.get<Issue[]>('issues',[])}
  }
  protected restore(input:unknown){
    // No overwrite path. Caller authentication and the target's passkeys stay
    // independent of the restored project data.
    check(!this.rows('SELECT name FROM workspace LIMIT 1').length,409,'Restore requires an empty workspace.')
    let data:Archive
    try{data=checkArchive(input)}catch{check(false,400,'Invalid workspace backup.')}
    check(!data.imported||Date.parse(data.imported.syncedAt)<=Date.now()+300000,400,'Import time is in the future.')
    this.ctx.storage.transactionSync(()=>{
      if(data.imported)this.saveSnapshot(data.imported)
      this.set('repos',data.projects)
      this.set('nativeRuns',data.runs)
      this.set('releases',data.releases??[])
      this.set('sequence',data.sequence)
      this.set('threads',data.threads)
      this.set('pulls',data.pulls)
      this.set('issues',data.issues)
      if(data.pins)this.set('pins',data.pins)
    })
    this.imported=data.imported
    return {projects:data.projects.length+(data.imported?.projects.length??0),discussions:data.threads.length,
      runs:data.runs.length+(data.imported?.runs.length??0)}
  }
  protected nativeProjects(){return this.get<Project[]>('repos',[])}
  protected updateProject(project:Project) {
    const existing=this.nativeProjects()
    const prior=existing.find(p=>p.id===project.id)
    if(prior && JSON.stringify(prior)===JSON.stringify(project))return
    this.ctx.storage.transactionSync(()=>this.set('repos',[project,...existing.filter(p=>p.id!==project.id)]))
  }
  protected threads(){return this.get<NativeThread[]>('threads',[])}
  protected nativeRuns(){return this.get<Run[]>('nativeRuns',[])}
  protected saveNativeRun(run:Run){
    const rows=[run,...this.nativeRuns().filter(r=>r.id!==run.id)]
    if(rows.length>200){
      // A long queue cannot evict a lease (or the self pipeline) mid-build.
      const production=rows.find(r=>r.projectId===selfId&&r.branch==='main'&&r.runner==='cloudflare')
      const i=rows.findLastIndex(r=>r!==production&&r.intent?.state!=='unknown'&&r.state!=='queued'&&r.state!=='running')
      check(i>0,409,'All runner slots are reserved. Try again after a run finishes.')
      rows.splice(i,1)
    }
    this.set('nativeRuns',rows)
    return run
  }
  protected releases(){return this.get<Deployment[]>('releases',[])}
  protected saveRelease(dep:Deployment){
    const rows=Arr.prepend(this.releases(),dep)
    if(rows.length>200){
      const self=rows.find(r=>r.projectId===selfId)
      rows.splice(rows.findLastIndex(r=>r!==self),1)
    }
    this.set('releases',rows)
  }
  protected recordRelease(version:string,runId:string,deployer?:Deployment['deployer']){
    check(version===this.env.CF_VERSION_METADATA.id,409,'The requested Worker version is not serving this request.')
    const releases=this.releases()
    const id='worker-'+version
    const existing=releases.find(d=>d.id===id)
    if(existing){
      check(existing.runId===runId,409,'This version already has a release.')
      return existing
    }
    const run=this.nativeRuns().find(r=>r.id===runId)
    check(run?.projectId==='local-branchline'&&run.state==='passed'&&run.artifact&&run.jobs?.every(j=>j.state==='passed')&&
      ((run.source==='local'&&run.jobs.length===6&&!this.env.BRANCHLINE_RELEASE)||
      (run.source==='artifacts'&&run.runner==='cloudflare'&&this.env.BRANCHLINE_RELEASE===releaseMarker(run)&&
        run.jobs.length===stages.length&&checkedMask(run)===63)),409,'This release requires a verified Branchline build.')
    const bundle=this.env.BRANCHLINE_BUNDLE_SHA256
    if(bundle)check(run.artifact===bundle&&deployer==='alchemy',409,'Verification does not match the serving bundle.')
    const now=new Date().toISOString()
    const dep:Deployment={id,runId,projectId:run.projectId,environment:'Production',state:'passed',sha:run.sha,branch:run.branch,
      actor:run.runner==='cloudflare'?'Branchline CI':'Studio owner',deployer,snapshot:run.title==='Working tree checks',createdAt:now,updatedAt:now}
    this.ctx.storage.transactionSync(()=>this.saveRelease(dep))
    return dep
  }
  protected recordRun(run:Run) {
    const history=this.nativeRuns()
    const duplicate=history.find(r=>r.id===run.id || (run.retryOf && run.retryOf===r.retryOf))
    if(duplicate)return duplicate
    // Record a signed verification and advance its project in one commit.
    // Redelivery is a no-op and a late result cannot move a newer head back.
    const local=run.projectId==='local-branchline'
    const repos=local?this.nativeProjects():[]
    const advance=local&&!repos.some(isSelf)&&!history.some(r=>r.projectId===run.projectId&&Date.parse(r.startedAt)>Date.parse(run.startedAt))
    this.ctx.storage.transactionSync(()=>{
      if(advance){
        const project:Project={id:run.projectId,name:'branchline',source:'local',owner:this.snapshot()?.owner??'studio',
          branch:run.branch,head:run.sha,language:'Blood',updatedAt:run.updatedAt,fork:false,archived:false,private:true}
        this.set('repos',[project,...repos.filter(p=>p.id!==run.projectId)])
      }
      if(run.number===0){
        run.number=this.get('sequence',0)+1
        this.set('sequence',run.number)
      }
      this.saveNativeRun(run)
    })
    return run
  }
  protected viewTag(representation='workspace'){
    const sync=this.syncStatus()
    const passkeys=this.rows<{n:number}>('SELECT count(*) AS n FROM passkeys')[0].n
    return 'W/"'+[this.revision,+sync.connected,+!!sync.requested,+sync.error,passkeys,representation].join('-')+'"'
  }
  // Projection data is disposable. A hibernated Studio rebuilds from one
  // committed snapshot. Session checks and sync state never come from here.
  private cached?:{revision:string;directory:string;base:Snapshot|null;data:Dashboard;index:ReturnType<typeof overviewIndex>;lookup:ReturnType<typeof catalogIndex>}
  private projection(){
    const imported=this.snapshot()
    const prior=this.cached
    if(prior?.revision===this.contentRevision){
      if(prior.base===imported)return prior
      if(prior.base&&imported&&sameRecords(prior.base,imported)){
        const syncedAt=asOfFor(imported,prior.data.runs[0])
        // A new UTC date changes all reporting windows even on a quiet day.
        if(syncedAt.slice(0,10)===prior.data.syncedAt.slice(0,10)){
          const data={...prior.data,syncedAt,since:imported.since,lastImport:imported.syncedAt,notices:imported.notices}
          return this.cached={...prior,base:imported,data}
        }
      }
    }
    const base=imported??emptySnapshot('studio')
    const projects=[...base.projects,...this.nativeProjects()].sort(recentFirst)
    const ids=new Set(projects.map(p=>p.id))
    const runs=[...this.nativeRuns().filter(run=>ids.has(run.projectId)),...base.runs].sort(byStart)
    const threads=this.threads()
    const open=new Set(threads.filter(t=>t.open).map(t=>t.id))
    const nativePulls=this.get<Pull[]>('pulls',[]),nativeIssues=this.get<Issue[]>('issues',[])
    const pulls=[...nativePulls.filter(p=>open.has(p.id)),...base.pulls].sort(recentFirst)
    const issues=[...nativeIssues.filter(p=>open.has(p.id)),...base.issues].sort(recentFirst)
    const closedIssues=nativeIssues.filter(p=>!open.has(p.id)).sort(recentFirst)
    const closedPulls=nativePulls.filter(p=>!open.has(p.id)).sort(recentFirst)
    const checks=new Map<string,Run['state']>()
    for(const r of runs)if(r.source==='artifacts'){
      const key=r.projectId+'/'+r.sha
      if(!checks.has(key))checks.set(key,r.state)
    }
    for(const p of nativePulls)if(open.has(p.id))p.checks=checks.get(p.projectId+'/'+p.head)??'unknown'
    const recent=new Set(runs.map(r=>r.projectId))
    const initial=projects.filter(p=>recent.has(p.id)).slice(0,4).map(p=>p.id)
    const pins=initial
    const {decisions,blocked}=engine.reviewsFor(pulls)
    const asOf=asOfFor(base,runs[0])
    const daily=dailyIndex(runs,asOf)
    const ratesFor=(id:string)=>Object.fromEntries(ranges.map(days=>{
      const stats=periodStats(daily,id,days)
      return [String(days),engine.rate(stats.passed,stats.failed)]
    }))
    const rates=ratesFor('')
    const projectRates=Object.fromEntries([...recent].map(id=>[id,ratesFor(id)]))
    const deployments=[...this.releases().filter(r=>ids.has(r.projectId)),...base.deployments].sort(recentFirst)
    const data:Dashboard={...base,syncedAt:asOf,projects,pulls,issues,runs,deployments,pins,decisions,threads,closedIssues,closedPulls,
      rates,projectRates,lastImport:imported?.syncedAt??null,gitEnabled:!!this.env.REPOS,personal:!!this.env.BRANCHLINE_INSTALL,
      local:false,passkeys:0,sync:this.syncStatus()}
    const index=overviewIndex(data,blocked,daily)
    // A directory is bound to this Studio instance. A cold start, rename,
    // source change or ownership change always sends a complete replacement.
    const same=prior&&index.options.length===prior.index.options.length&&index.options.every((item,i)=>{
      const before=prior.index.options[i]
      return item.id===before.id&&item.name===before.name&&item.source===before.source
    })
    const directory=same?prior.directory:crypto.randomUUID()
    this.cached={revision:this.contentRevision,directory,base:imported,data,index,lookup:catalogIndex(data)}
    return this.cached
  }
  protected directoryTag(){return this.projection().directory}
  private pins(){
    const {data,index}=this.projection()
    return this.get<string[]>('pins',data.pins).filter(id=>index.projects.has(id))
  }
  protected pin(id:string,pinned:boolean){
    check(this.projection().index.projects.has(id),404,'Unknown project.')
    const prior=this.pins()
    const pins=prior.filter(p=>p!==id)
    if(pinned)pins.unshift(id)
    check(pins.length<=12,409,'Unpin a project before adding another.')
    // Confirming a suggested pin makes the whole list explicit. It must
    // survive later runs and restore even when the visible order is unchanged.
    if(!this.get<string[]|null>('pins',null)||pins.join(',')!==prior.join(','))this.set('pins',pins)
    return pins
  }
  protected dashboard(local:boolean):Dashboard{
    const {data}=this.projection()
    return {...data,local,pins:this.pins(),passkeys:this.rows('SELECT id FROM passkeys').length,sync:this.syncStatus()}
  }
  private currentView(local:boolean){
    const {index,lookup}=this.projection()
    const data=this.dashboard(local)
    const pins=data.pins.map(id=>{
      const {name,source}=index.projects.get(id)!
      return {id,name,source}
    })
    return {data,index:{...index,pins},lookup}
  }
  protected overview(local:boolean,query:OverviewQuery){
    const {data,index}=this.currentView(local)
    return overviewFor(data,index,query)
  }
  protected catalog(local:boolean,query:CatalogQuery,states?:ReadonlyMap<string,Enrollment>){
    const {data,index,lookup}=this.currentView(local)
    const result=catalogFor(data,index,lookup,query,local?undefined:this.env.CF_VERSION_METADATA.id,states)
    if(query.page!=='settings')return result
    const {parts,received}=this.publication()
    return parts.length?{...result,transfer:{received,total:parts.reduce((total,p)=>total+p.bytes,0)}}:result
  }
  protected search(local:boolean,q:string){
    const {data,index}=this.currentView(local)
    return searchFor(data,index,q)
  }
  protected createThread(kind:NativeThread['kind'],project:Project,title:string,body:string,revision?:{branch:string;base:string;head:string;target:string}){
    const owner=this.snapshot()?.owner??'studio'
    const records=this.threads()
    const number=records.filter(t=>t.projectId===project.id).length+1
    const id=kind+'-'+crypto.randomUUID()
    const now=new Date().toISOString()
    const shared={id,projectId:project.id,title,number,author:owner,createdAt:now,updatedAt:now,comments:0,labels:[]}
    const thread:NativeThread={id,kind,projectId:project.id,open:true,body,comments:[],head:revision?.head??null,base:revision?.target??null}
    this.ctx.storage.transactionSync(()=>{
      this.set('threads',[thread,...records])
      if(revision){
        const pull:Pull={...shared,base:revision.base,branch:revision.branch,head:revision.head,draft:false,
          checks:'unknown',review:'none',additions:0,deletions:0,files:0,conflicted:false}
        this.set('pulls',[pull,...this.get<Pull[]>('pulls',[])])
      }else this.set('issues',[shared,...this.get<Issue[]>('issues',[])])
    })
    return {id,number}
  }
  protected editThread(id:string,text:string|undefined,open:boolean|undefined){
    const threads=this.threads()
    const thread=threads.find(t=>t.id===id)
    check(thread,404,'Thread not found.')
    const at=new Date().toISOString()
    if(text)thread.comments.push({at,text})
    if(open!==undefined)thread.open=open
    const key=thread.kind==='pull'?'pulls':'issues'
    const items=this.get<Issue[]>(key,[])
    const current=items.find(i=>i.id===id)
    check(current,404,'Item not found.')
    current.comments=thread.comments.length
    current.updatedAt=at
    this.ctx.storage.transactionSync(()=>{this.set('threads',threads);this.set(key,items)})
    return {id}
  }
}
