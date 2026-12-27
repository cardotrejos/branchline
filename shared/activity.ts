import * as Arr from 'effect/Array'
import type {Run} from './model.ts'
export const ranges=[7,14,30] as const
export type Period = typeof ranges[number]

export function activity(runs:Run[],days:number,asOf:string){
  // Use complete UTC day boundaries on the API and client, independent of the host's time zone.
  const end=Date.parse(asOf.slice(0,10)+'T00:00:00Z')
  const start=end-(days-1)*86400000
  const buckets=days<=0?[]:Arr.makeBy(days,i=>({
    date:new Date(start+i*86400000).toISOString().slice(0,10),passed:0,failed:0,other:0,total:0
  }))
  let failed=0,passed=0,count=0,time=0,measured=0
  for(const r of runs){
    const index=Math.floor((Date.parse(r.startedAt)-start)/86400000)
    const bucket=buckets[index]
    if(!bucket) continue
    bucket.total++
    count++
    if(r.state==='failed') {failed++;bucket.failed++}
    else if(r.state==='passed') {passed++;bucket.passed++}
    else bucket.other++
    if((r.state==='failed'||r.state==='passed') && r.duration!==null){time+=r.duration;measured++}
  }
  return {buckets,failed,passed,count,duration:measured?Math.round(time/measured):null}
}

export type Day=ReturnType<typeof activity>['buckets'][number]

// Single pass for all projects and every period, including zero-run days.
// The returned buckets stay local to the revision that owns them.
export function dailyIndex(runs:Run[],asOf:string){
  const zero=activity([],30,asOf).buckets
  const start=Date.parse(zero[0].date+'T00:00:00Z')
  const empty=()=>zero.map(bucket=>({...bucket}))
  const all=empty()
  const scopes=new Map<string,Day[]>([['',all]])
  for(const run of runs){
    const day=Math.floor((Date.parse(run.startedAt)-start)/86_400_000)
    if(day<0||day>=30)continue
    let project=scopes.get(run.projectId)
    if(!project){project=empty();scopes.set(run.projectId,project)}
    const outcome=run.state==='passed'?'passed':run.state==='failed'?'failed':'other'
    project[day][outcome]++
    project[day].total++
    all[day][outcome]++
    all[day].total++
  }
  return {zero,scopes}
}

export function periodStats(daily:ReturnType<typeof dailyIndex>,project:string,days:Period){
  const buckets=(daily.scopes.get(project)??daily.zero).slice(-days)
  let count=0,passed=0,failed=0
  for(const bucket of buckets){
    count+=bucket.total
    passed+=bucket.passed
    failed+=bucket.failed
  }
  return {buckets,count,passed,failed}
}
