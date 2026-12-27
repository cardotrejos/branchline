import {createHash} from 'node:crypto'
import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import * as S from 'effect/Schema'
import {strict,type Snapshot} from '../shared/model.ts'
import {batchSize,missing,fragments,snapshotLimit,started} from '../shared/transfer.ts'
import {admin} from './owner.ts'
import {required} from './runtime.ts'

export function prepareSnapshot(data:Snapshot){
  const split=fragments(data)
  const chunks=split.map(f=>f.content)
  const parts=split.map(({content,...layout})=>({
    ...layout,
    sha256:createHash('sha256').update(content).digest('base64url'),bytes:Buffer.byteLength(content)
  }))
  return {chunks,parts}
}

export const begin=Effect.fn('refresh.begin')(function*(origin:string){
  const reply=yield* admin(origin,'/admin/refresh/start')
  return yield* S.decodeUnknownEffect(started,strict)(reply).pipe(Effect.mapError(()=>Error('Unexpected refresh response.')))
})

// Retrying an immutable part, manifest or receipt is safe. Each retry gets a
// fresh owner proof. Starting another generation is never an automatic retry.
const send=(origin:string,step:string,body:unknown)=>admin(origin,'/admin/refresh/'+step,body).pipe(
  Effect.retry({times:1,schedule:Schedule.spaced(600),while:error=>!/returned 4\d\d/.test(error.message)}))

export const transfer=Effect.fn('refresh.transfer')(function*(origin:string,generation:number,data:Snapshot){
  const {parts,chunks}=prepareSnapshot(data)
  const total=parts.reduce((sum,p)=>sum+p.bytes,0)
  yield* required(total<=snapshotLimit,'Snapshot is over the 12 MiB limit.')
  const reply=yield* send(origin,'plan',{generation,parts})
  const plan=yield* S.decodeUnknownEffect(missing,strict)(reply).pipe(Effect.mapError(()=>Error('Invalid part request.')))
  yield* required(plan.missing.every(i=>i<chunks.length)&&new Set(plan.missing).size===plan.missing.length,'Invalid missing part index.')
  let sent=0
  for(let i=0;i<plan.missing.length;i+=batchSize){
    const batch=plan.missing.slice(i,i+batchSize).map(index=>({index,content:chunks[index]}))
    yield* send(origin,'stage',{generation,parts:batch})
    sent+=batch.reduce((sum,p)=>sum+parts[p.index].bytes,0)
  }
  const result=yield* send(origin,'publish',{generation})
  return {...result,generation,parts:parts.length,changed:plan.missing.length,sent,total}
})
