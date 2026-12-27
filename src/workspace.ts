import type * as Effect from 'effect/Effect'
import {createContext, useContext} from 'react'
import type {Detail,Project} from '../shared/model'
import type {Progress} from '../shared/transfer'
import type {Catalog} from '../shared/catalog'
export {sourceName,match} from '../shared/catalog'
import type {Brief,OverviewData,Selection} from '../shared/overview'

export const sections={overview:"Overview",projects:"Projects",pulls:"Pull requests",runs:"CI/CD",deployments:"Deployments",issues:"Issues",settings:"Settings",project:"Project"}
export type Section=keyof typeof sections
export type Query={setup?:'ci';project?:string;status?:string;date?:string;period?:string;tab?:string;q?:string;take?:string;offset?:string}
export type Panel =
  | Detail
  | {type:"new"} | {type:"search"} | {type:"shortcut"}
  | {type:"access";entry:Project}
  | {type:"create";entry:Project;kind:"issue"|"pull"}
  | {type:"source";content:string;name:string}

export function locationState(){
  const path=location.pathname.split('/')[1]
  const page:Section=Object.hasOwn(sections,path)?path as Section:'overview'
  const params=Object.fromEntries(new URLSearchParams(location.search)) as Query
  return {page,params}
}
export function linkTo(section:Section,params:Query={}){
  const keys=new URLSearchParams()
  for (const [k,v] of Object.entries(params))if(v)keys.set(k,v)
  return (section==="overview"?"/":"/"+section)+(keys.size?"?"+keys.toString():"")
}
export function progressLabel(progress:Progress){
  if(progress.step==='publish')return 'Saving snapshot…'
  const label={projects:'Projects',histories:'CI histories',jobs:'Job summaries'}[progress.step]
  return label+' '+progress.done+'/'+progress.total
}
export type WorkspaceUI={
  data:OverviewData|Catalog
  page:Section
  params:Query
  panel:Panel|null
  show:(panel:Panel|null)=>void
  inspect:(ref:Selection)=>void
  navigate:(target:Section,params?:Query,replace?:boolean)=>void
  open:(project:Brief,tab?:string)=>void
  refresh:()=>Effect.Effect<unknown>
  sync:(full?:boolean)=>void
  togglePin:(p:Brief)=>Effect.Effect<void>
  notify:(message:string,kind?:'error')=>void
  syncing:boolean
  progress?:Progress
  live:boolean
  logout:()=>void
}
export const Context=createContext<WorkspaceUI|null>(null)
export function useWorkspace(){
  const context=useContext(Context)
  if(!context)throw Error('No workspace')
  return context
}
export function useCatalog(){
  const context=useWorkspace()
  if(!('page' in context.data))throw Error('No active catalog')
  return {...context,data:context.data}
}
export function useInspector(){
  const context=useWorkspace()
  if(!context.data.detail)throw Error('No active inspector')
  return {...context,data:context.data.detail}
}
export function age(timestamp:string,suffix=false){
  const seconds=Math.floor((Date.now()-Date.parse(timestamp))/1000)
  if(seconds<60)return 'now'
  const [n,unit]=seconds<3600?[60,'m']:seconds<86400?[3600,'h']:seconds<86400*30?[86400,'d']:seconds<86400*365?[86400*30,'mo']:[86400*365,'y']
  return Math.floor(seconds/Number(n))+String(unit)+(suffix?' ago':'')
}
export function duration(time:number|null) {
  if(time===null)return '—'
  if(time<1)return '<1s'
  if(time<60)return time+'s'
  if(time<3600)return Math.floor(time/60)+'m '+time%60+'s'
  return Math.floor(time/3600)+'h '+Math.floor(time%3600/60)+'m'
}
export const fmt=(n:number)=>n.toLocaleString('en-US')
export const dateText=(date:string)=>new Date(date).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit',year:'numeric'})
export const readable=(date:string)=>new Date(date).toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'})
