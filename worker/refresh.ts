import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import * as Result from 'effect/Result'
import {createEngine,type Lease} from '../shared/engine'
import module from '../shared/engine.wasm'
import {checkGithub,snapshotSchema,strict,type Dashboard,type Run,type Snapshot,type Deployment} from '../shared/model'
import {sections,snapshotLimit,type Manifest,type Part,type Stage} from '../shared/transfer'
import {check,digest,Problem,type Env} from './common'
import {Access} from './auth'
import {groupParts,retained,sameRecords,decodeSegments,type Verified} from './segments'

export const engine=createEngine(module)
type Source='cli'|'legacy'|'github'
type Owner=Lease&{source:Source;requested:string|null;full?:boolean}
type Publication={generation:number;parts:readonly Part[];written:number;received:number}
const size=(text:string)=>new TextEncoder().encode(text).byteLength
const expired=(state:Owner)=>!!state.requested&&Date.now()-Date.parse(state.requested)>=300_000
const counts=(data:Snapshot)=>({projects:data.projects.length,pulls:data.pulls.length,runs:data.runs.length,
  issues:data.issues.length,deployments:data.deployments.length,syncedAt:data.syncedAt})

// One storage writer, one active lease and one immutable plan per Studio.
// The staging table is never part of a read, a backup or a view validator.
export class Imports extends Access {
  protected forgetProjectCI(_ids:Set<string>){}
  protected imported:Snapshot|null=null
  // A cold instance never trusts digest metadata without the stored bytes.
  private verified?:Verified
  constructor(ctx:DurableObjectState,env:Env){
    super(ctx,env)
    this.rows('CREATE TABLE IF NOT EXISTS incoming(seq INTEGER PRIMARY KEY,content TEXT NOT NULL)')
  }
  protected snapshot():Snapshot|null{
    if(this.imported)return this.imported
    const parts=this.get('parts',0)
    if(!parts)return null
    const data=Array.from({length:parts},(_,i)=>this.get('snapshot-'+i,'')).join('')
    this.imported=JSON.parse(data) as Snapshot
    return this.imported
  }
  protected publication(){
    return this.get<Publication>('publication',{generation:0,parts:[],written:0,received:0})
  }
  protected owner():Owner{
    return this.get<Owner>('refresh',{generation:0,phase:0,source:'legacy',requested:null})
  }
  protected syncStatus():Dashboard['sync']{
    const state=this.owner()
    const stale=expired(state)
    return {connected:false,
      requested:stale?null:state.requested,error:stale||state.phase===3||this.get('syncError',false)}
  }
  protected syncReport(){return this.syncStatus()}
  private saveOwner(next:Owner){
    this.rows('DELETE FROM incoming')
    this.set('refresh',next)
    // Preserve the previous Worker's status fields for in-place rollback.
    this.set('syncRequested',next.requested)
    this.set('syncError',next.phase===3)
  }
  protected beginRefresh(source:Source,takeover=false,full=false){
    const state=this.owner()
    const {action,phase}=engine.refresh(state,0,takeover?'takeover':'begin',{expired:expired(state)})
    if(action==='coalesce')return {generation:state.generation,issued:false}
    check(action==='issue'&&state.generation<0xffff_ffff,409,'Refresh generation exhausted.')
    const generation=state.generation+1
    this.ctx.storage.transactionSync(()=>this.saveOwner({source,generation,phase,full,requested:new Date().toISOString()}))
    return {generation,issued:true}
  }
  protected failRefresh(generation:number){
    const state=this.owner()
    const {action,phase}=engine.refresh(state,generation,'fail',{expired:expired(state)})
    if(action==='receipt')return {ok:true}
    check(action==='fail',409,'Refresh is no longer active.')
    this.ctx.storage.transactionSync(()=>this.saveOwner({...state,phase,requested:null}))
    return {ok:true}
  }
  private checkStage(generation:number,conflict=false,duplicate=false){
    const state=this.owner()
    const {action}=engine.refresh(state,generation,'stage',{expired:expired(state),conflict,duplicate})
    check(action!=='conflict',409,'The refresh plan is immutable.')
    check(action==='stage'||action==='receipt',409,'Refresh is no longer active.')
    return action
  }
  private plan():Manifest|undefined{
    const row=this.rows<{content:string}>('SELECT content FROM incoming WHERE seq=-1')[0]
    return row&&JSON.parse(row.content)
  }
  private existing(){
    return new Map(this.publication().parts.map((p,i)=>[p.sha256,i]))
  }
  protected prepare(plan:Manifest){
    const {generation,parts}=plan
    check(parts.reduce((sum,p)=>sum+p.bytes,0)<=snapshotLimit,413,'Snapshot is too large.')
    const prior=this.plan()
    const raw=JSON.stringify(plan)
    const action=this.checkStage(generation,!!prior&&raw!==JSON.stringify(prior),!!prior)
    if(action==='stage')this.rows('INSERT INTO incoming VALUES(-1,?)',raw)
    const stored=this.existing()
    const sent=new Set(this.rows<{seq:number}>('SELECT seq FROM incoming').map(p=>p.seq))
    return {missing:parts.flatMap((p,i)=>stored.has(p.sha256)||sent.has(i)?[]:[i])}
  }
  protected readonly stage=Effect.fn('studio.stage')({self:this},function*(this:Imports,input:Stage){
    const {generation,parts}=input
    this.checkStage(generation)
    const plan=this.plan()
    check(plan&&plan.generation===generation,409,'Send a manifest before adding parts.')
    check(new Set(parts.map(p=>p.index)).size===parts.length,400,'Duplicate part index.')
    for(const {index,content} of parts){
      const expected=plan.parts[index]
      check(expected&&size(content)===expected.bytes&&expected.sha256===(yield* digest(content)),409,'Part does not match the manifest.')
    }
    // Web Crypto yields. Check ownership again immediately before the write.
    this.checkStage(generation)
    this.ctx.storage.transactionSync(()=>{
      for(const {index,content} of parts)this.rows('INSERT OR IGNORE INTO incoming VALUES(?,?)',index,content)
    })
    return {ok:true}
  })
  protected readonly publish=Effect.fn('studio.publish')({self:this},function*(this:Imports,generation:number){
    const state=this.owner()
    const start=engine.refresh(state,generation,'publish',{expired:expired(state)})
    if(start.action==='receipt')return counts(this.snapshot()!)
    check(start.action==='incomplete',409,'Refresh is no longer active.')
    const plan=this.plan()
    check(plan&&plan.generation===generation,409,'The refresh has no manifest.')
    const prior=this.existing()
    const previous=this.verified
    let layout:ReturnType<typeof groupParts>
    try{layout=groupParts(plan.parts)}catch{throw new Problem(400,'Invalid snapshot layout.')}
    const keep=retained(layout,plan.parts,previous)
    const chunks=Array<string|undefined>(plan.parts.length).fill(undefined)
    let received=0
    for(const [i,expected] of plan.parts.entries()){
      if(keep.has(i))continue
      const slot=prior.get(expected.sha256)
      const content=slot===undefined?
        this.rows<{content:string}>('SELECT content FROM incoming WHERE seq=?',i)[0]?.content:
        this.get('snapshot-'+slot,'')
      check(content&&size(content)===expected.bytes,409,'The refresh is missing a part.')
      // Also guard against older Worker versions changing the legacy layout.
      if(slot!==undefined)check((yield* digest(content))===expected.sha256,409,'The base snapshot changed.')
      else received+=expected.bytes
      chunks[i]=content
    }
    const current=this.owner()
    const {action,phase}=engine.refresh(current,generation,'publish',{complete:true,expired:expired(current)})
    if(action==='receipt')return counts(this.snapshot()!)
    check(action==='publish',409,'Refresh is no longer active.')
    let verified:Verified
    try{verified=decodeSegments(layout,plan.parts,chunks,previous)}
    catch{throw new Problem(400,'Invalid or noncanonical project metadata.')}
    const data=this.validateSnapshot(verified.data)
    return this.commit(data,{...current,phase,requested:null},chunks,plan.parts,received,verified)
  })

  private validate(input:unknown){
    const parsed=S.decodeUnknownResult(snapshotSchema,strict)(input)
    check(Result.isSuccess(parsed),400,'Invalid project metadata.')
    return this.validateSnapshot(parsed.success)
  }
  private validateSnapshot(data:Snapshot){
    const old=this.snapshot()
    check(!old||old.owner===data.owner,409,'This workspace already belongs to another owner.')
    if(!old||!sameRecords(old,data)){
      try{checkGithub(data)}catch{check(false,400,'Expected consistent, owned GitHub metadata.')}
    }
    if(old){
      const difference=Date.parse(data.syncedAt)-Date.parse(old.syncedAt)
      check(difference>0||(difference===0&&JSON.stringify(old)===JSON.stringify(data)),409,'A newer or conflicting import is available.')
    }
    check(Date.parse(data.syncedAt)<=Date.now()+300000,400,'Snapshot time is in the future.')
    return data
  }
  // A cloud publication supersedes any in-flight pre-migration import.
  protected replace(input:unknown,source:'legacy'|'github'='legacy'){
    const data=this.validate(input)
    const state=this.owner()
    check(source==='github'||!state.requested||expired(state)||state.source==='legacy',409,'Another refresh is already in progress.')
    const generation=state.generation+1
    check(generation<=0xffff_ffff,409,'Refresh generation exhausted.')
    const chunks=sections(data)
    const received=chunks.reduce((sum,text)=>sum+size(text),0)
    check(received<=snapshotLimit,413,'Snapshot is too large.')
    return this.commit(data,{generation,phase:2,requested:null,source},chunks,[],received)
  }
  private commit(data:Snapshot,owner:Owner,chunks:(string|undefined)[],parts:readonly Part[],received:number,verified?:Verified){
    const previous=this.snapshot()?.projects
    const owned=previous!==data.projects?new Set(data.projects.map(p=>p.id)):null
    const revoked=new Set(owned?previous?.filter(p=>!owned.has(p.id)).map(p=>p.id):[])
    this.ctx.storage.transactionSync(()=>{
      // Drop only associations for GitHub projects that left the inventory.
      // Re-adding a repository must not restore prior pins or local evidence.
      if(revoked.size){
        const pins=this.get<string[]|null>('pins',null)
        if(pins?.some(id=>revoked.has(id)))this.set('pins',pins.filter(id=>!revoked.has(id)))
        const releases=this.get<Deployment[]>('releases',[])
        if(releases.some(d=>revoked.has(d.projectId)))this.set('releases',releases.filter(d=>!revoked.has(d.projectId)))
        this.forgetProjectCI(revoked)
        const runs=this.get<Run[]>('nativeRuns',[])
        if(runs.some(r=>revoked.has(r.projectId)))this.set('nativeRuns',runs.filter(r=>!revoked.has(r.projectId)))
      }
      const written=this.saveSnapshot(data,chunks)
      this.set('publication',{generation:owner.generation,parts,written,received})
      this.saveOwner(owner)
    })
    this.imported=data
    this.verified=verified
    return counts(data)
  }
  protected saveSnapshot(data:Snapshot,chunks:(string|undefined)[]=sections(data)){
    const previous=this.get('parts',0)
    let written=0
    for(const [i,content] of chunks.entries()){
      if(content===undefined)continue
      const key='snapshot-'+i
      if(i<previous&&this.get(key,'')===content)continue
      this.set(key,content)
      written++
    }
    for(let i=chunks.length;i<previous;i++)this.rows('DELETE FROM workspace WHERE name=?','snapshot-'+i)
    if(chunks.length!==previous)this.set('parts',chunks.length)
    return written
  }
}
