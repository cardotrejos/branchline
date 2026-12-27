import * as S from 'effect/Schema'
import type {Engine} from '../shared/engine'
import type {Run} from '../shared/model'
import {capacitySummary,leaseSeconds,type CapacitySummary} from '../shared/project-ci'

const dayMs=86_400_000
const day=(at:number)=>Math.floor(at/dayMs)
const limit=(minutes?:number)=>minutes===undefined?0:minutes*60
const receipt=(r:Run)=>r.intent?.state==='reconciling'
const ready=(r:Run)=>r.source==='branchline'&&r.state==='queued'&&r.review?.state!=='waiting'
type Usage={seconds:number;starts:number;reserved:number}

// The calling Studio transaction owns the run transition and the charge.
// Debit the full lease before dispatch. If the caller never comes back,
// the charge survives independently of the bounded run history.
export class Capacity {
  constructor(private sql:SqlStorage,private engine:Engine){
    sql.exec('CREATE TABLE IF NOT EXISTS ci_days(day INTEGER,project TEXT,seconds INTEGER,starts INTEGER,PRIMARY KEY(day,project))')
    sql.exec('CREATE TABLE IF NOT EXISTS ci_holds(id TEXT PRIMARY KEY,project TEXT,started INTEGER,day INTEGER)')
  }
  forget(project:string){
    this.sql.exec('DELETE FROM ci_holds WHERE project=?',project)
    this.sql.exec('DELETE FROM ci_days WHERE project=?',project)
  }
  private usage(project:string,at:number):Usage{
    return this.sql.exec<Usage>(`SELECT seconds,starts,
      (SELECT COUNT(*) FROM ci_holds h WHERE h.project=d.project AND h.day=d.day)*? AS reserved
      FROM ci_days d WHERE day=? AND project=?`,leaseSeconds,day(at),project).toArray()[0]??{seconds:0,starts:0,reserved:0}
  }
  // Query once for all capped projects. A hold must not block unrelated work
  // or a read-only reconciliation, even when it is the oldest queue entry.
  next(rows:Run[],policy?:string){
    const held=new Set<string>()
    for(const r of this.sql.exec<{project:string;seconds:number;minutes:number}>(`SELECT d.project,d.seconds,
      json_extract(c.config,'$.recipe.dailyMinutes') AS minutes FROM ci_days d JOIN project_ci c
      ON d.project=c.id WHERE d.day=? AND json_extract(c.config,'$.recipe.dailyMinutes') IS NOT NULL`,day(Date.now())).toArray()){
      if(this.engine.capacity(limit(r.minutes),r.seconds,leaseSeconds)==='hold')held.add(r.project)
    }
    return rows.findLast(r=>ready(r)&&(!r.review||!!policy)&&(!held.has(r.projectId)||receipt(r)))
  }
  reserve(run:Run,minutes?:number){
    const at=Date.now(),today=day(at)
    const {seconds}=this.usage(run.projectId,at)
    if(this.engine.capacity(limit(minutes),seconds,leaseSeconds)!=='reserve')return false
    this.sql.exec('DELETE FROM ci_days WHERE day<?',today-30)
    this.sql.exec('INSERT INTO ci_holds VALUES(?,?,?,?)',run.id,run.projectId,at,today)
    this.sql.exec(`INSERT INTO ci_days VALUES(?,?,?,1) ON CONFLICT(day,project)
      DO UPDATE SET seconds=seconds+excluded.seconds, starts=starts+1`,today,run.projectId,leaseSeconds)
    return true
  }
  settle(run:Run,interrupted=false){
    const lease=this.sql.exec<{day:number;started:number}>(
      'SELECT day,started FROM ci_holds WHERE id=? AND project=?',run.id,run.projectId).toArray()[0]
    if(!lease)return
    const elapsed=Math.ceil((Date.now()-lease.started)/1000)
    const spent=interrupted||elapsed<0?leaseSeconds:Math.min(leaseSeconds,Math.max(1,elapsed))
    this.sql.exec('UPDATE ci_days SET seconds=seconds-? WHERE day=? AND project=?',leaseSeconds-spent,lease.day,run.projectId)
    this.sql.exec('DELETE FROM ci_holds WHERE id=?',run.id)
  }
  summary(id:string,minutes:number|undefined,history:Run[]):CapacitySummary{
    const at=Date.now()
    const usage=this.usage(id,at)
    const queued=history.filter(ready)
    const local=queued.filter(r=>r.projectId===id)
    const held=local.some(r=>this.engine.capacity(limit(minutes),usage.seconds,leaseSeconds,receipt(r))==='hold')
    const oldest=(items:Run[])=>items.reduce((age,r)=>Math.max(age,at-Date.parse(receipt(r)?r.updatedAt:r.review?.decidedAt??r.startedAt)),0)
    return S.decodeUnknownSync(capacitySummary)({usedSeconds:usage.seconds-usage.reserved,reservedSeconds:usage.reserved,starts:usage.starts,held,
      waiting:queued.length,active:history.filter(r=>r.source==='branchline'&&r.state==='running').length,
      oldestMs:oldest(queued),projectWaiting:local.length,projectOldestMs:oldest(local),limitSeconds:limit(minutes)||null,resetAt:new Date((day(at)+1)*dayMs).toISOString()})
  }
}
