import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {strict} from '../shared/model'
import {overviewSchema,syncReport,type OverviewData,type OverviewQuery} from '../shared/overview'
import {catalogSchema,resultsSchema,type Catalog} from '../shared/catalog'
import type {Selection} from '../shared/overview'
import type {Query,Section} from './workspace'
import {browser} from './runtime'

export class ApiError extends Data.TaggedError('ApiError')<{status:number;message:string}> {}
const request=(path:string,init:RequestInit)=>browser(signal=>fetch('/api/'+path,{
  ...init,signal,credentials:'same-origin',cache:'no-store',redirect:'error'
}))
const read=<T>(response:Response)=>browser(()=>response.json() as Promise<T>)

export function api<T>(path:string,body?:unknown){
  return Effect.gen(function*(){
    const response=yield* request(path,{
      method:body===undefined?'GET':'POST',headers:{'X-Branchline':'1','Content-Type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body)
    })
    if(!response.ok){
      const data=yield* read<{error?:string}>(response).pipe(Effect.orElseSucceed(()=>null))
      return yield* Effect.fail(new ApiError({status:response.status,message:data?.error||'Request failed. Please try again.'}))
    }
    return yield* read<T>(response)
  }).pipe(Effect.withSpan('api.'+path))
}
export const readSync=Effect.fn('api.syncStatus')(function*(){
  return yield* S.decodeUnknownEffect(syncReport,strict)(yield* api<unknown>('status')).pipe(
    Effect.mapError(()=>Error('Unable to read sync progress.')))
})
export type Current={key:string;etag:string|null;directory:string|null}&(
  | {kind:'overview';data:OverviewData}
  | {kind:'catalog';data:Catalog}
)
export function overviewKey(query:OverviewQuery){
  const search=new URLSearchParams({project:query.project,kind:query.kind,days:query.days,take:query.take})
  if(query.focus)search.set('focus',JSON.stringify(query.focus))
  return 'overview?'+search
}
export function catalogKey(page:Section,params:Query,focus:Selection|null){
  const search=new URLSearchParams({page})
  if(page==='projects'||page==='project'&&params.project?.startsWith('gh-'))search.set('ci','1')
  for(const key of ['tab','project','status','period','date','offset','q'] as const){
    const value=params[key]
    if(!value)continue
    if(key==='offset'&&!/^\d{1,5}$/.test(value))continue
    if(key==='project'&&!/^[a-zA-Z0-9-]{1,100}$/.test(value))continue
    search.set(key,value.slice(0,key==='q'?512:key==='project'?100:48))
  }
  if(focus)search.set('focus',JSON.stringify(focus))
  return 'catalog?'+search
}
export const search=Effect.fn('api.search')(function*(q:string){
  return yield* S.decodeUnknownEffect(resultsSchema,strict)(yield* api<unknown>('search',{q})).pipe(
    Effect.mapError(()=>Error('Unable to read search results.')))
})
export const load=Effect.fn('api.read')(function*(key:string,previous:Current|null){
  const prior=previous?.key===key?previous:null
  const headers=new Headers()
  if(prior?.etag)headers.set('If-None-Match',prior.etag)
  if(previous?.directory)headers.set('X-Branchline-Directory',previous.directory)
  const response=yield* request(key,{headers})
  if(prior&&response.status===304)return prior
  if(!response.ok)return yield* Effect.fail(new ApiError({status:response.status,message:'Unable to load the workspace. Please try again.'}))
  const etag=response.headers.get('etag')
  const directory=response.headers.get('X-Branchline-Directory')
  const reuse=response.headers.get('X-Branchline-Reuse')==='1'
  if(reuse&&(!directory||directory!==previous?.directory))
    return yield* Effect.fail(new ApiError({status:502,message:'The project list changed. Refresh to try again.'}))
  const saved=reuse?previous?.data.options:undefined
  const raw=yield* read<unknown>(response)
  if(key.startsWith('catalog?')){
    const data=yield* S.decodeUnknownEffect(catalogSchema,strict)(raw).pipe(
      Effect.mapError(()=>new ApiError({status:502,message:'This page could not be read. Refresh to try again.'})))
    return {key,etag,directory,kind:'catalog' as const,data:saved?{...data,options:saved}:data}
  }
  const data=yield* S.decodeUnknownEffect(overviewSchema,strict)(raw).pipe(
    Effect.mapError(()=>new ApiError({status:502,message:'The overview could not be read. Refresh to try again.'})))
  return {key,etag,directory,kind:'overview' as const,data:saved?{...data,options:saved}:data}
})
export const message=(error:unknown)=>error instanceof Error?error.message:'An unexpected error occurred.'
