import * as Arr from 'effect/Array'
import * as Order from 'effect/Order'
import type {Job} from './model.ts'

// Studio sees every status transition on one clock, including the two
// containers and the final receipt. Anchor each local check to that clock
// while preserving the duration and queue wait measured by the build.
export function trackStage(prior:Job,next:Job,offset:number):Job{
  if(next.state==='running'){
    return {...next,timing:prior.timing??{startMs:offset,elapsedMs:0}}
  }
  if(prior.state!=='running'||!prior.timing||next.state==='skipped')return next
  const {startMs}=prior.timing
  const measured=next.timing?.readyMs===undefined?undefined:next.timing
  const elapsedMs=measured?.elapsedMs??Math.max(0,offset-startMs)
  const wait=measured?.readyMs===undefined?undefined:Math.max(0,measured.startMs-measured.readyMs)
  const timing={...measured,startMs,elapsedMs,...(wait===undefined?{}:{readyMs:Math.max(0,startMs-wait)})}
  return {...next,duration:next.duration??Math.ceil(elapsedMs/1000),timing}
}

// Integrate the time with at least two jobs actually running. Three jobs
// overlapping for a second still contribute one second, never two or three.
export function intervals(jobs:readonly Job[]){
  const changes=new Map<number,number>()
  let measured=0
  for(const job of jobs){
    if(job.reused||!['passed','failed','canceled'].includes(job.state)||!job.timing)continue
    const {startMs,elapsedMs}=job.timing
    measured++
    const end=startMs+elapsedMs
    changes.set(startMs,(changes.get(startMs)??0)+1)
    changes.set(end,(changes.get(end)??0)-1)
  }
  let active=0,peak=0,span=0,parallel=0,covered=0
  for(const at of Arr.sort(changes.keys(),Order.Number)){
    if(active>0)covered+=at-span
    if(active>1)parallel+=at-span
    active+=changes.get(at)!
    peak=Math.max(peak,active)
    span=at
  }
  return {span,parallel,peak,measured,covered}
}
export function timeline(jobs:readonly Job[]){
  const {span,parallel,peak,measured}=intervals(jobs)
  return {span,parallel,peak,measured}
}
export function elapsed(ms:number){
  if(ms<1000)return ms+' ms'
  if(ms<60000)return Number((ms/1000).toFixed(2))+'s'
  const seconds=Math.floor(ms/1000)
  return Math.floor(seconds/60)+'m '+seconds%60+'s'
}

export const readTypes=['overview','list','detail'] as const
export type ReadType=typeof readTypes[number]
export type ReadTimes=Record<ReadType,readonly number[]>
export const noReads:ReadTimes={overview:[],list:[],detail:[]}
export function recordRead(prior:ReadTimes,type:ReadType,ms:number):ReadTimes{
  return {...prior,[type]:[...prior[type].slice(-49),Math.max(0,Math.round(ms))]}
}
export function distribution(times:readonly number[]){
  const sorted=Arr.sort(times,Order.Number)
  const count=sorted.length
  if(!count)return null
  return {count,median:Math.round((sorted[Math.floor((count-1)/2)]+sorted[Math.floor(count/2)])/2),
    p95:count>=20?sorted[Math.ceil(count*0.95)-1]:null}
}
