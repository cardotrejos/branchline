import * as Data from 'effect/Data'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'

export class RequestBodyError extends Data.TaggedError('RequestBodyError')<{
  status:number;message:string
}>{
  constructor(status:number,message:string){super({status,message})}
}
export type BodyRequest=Pick<Request,'headers'|'body'>

const unreadable=()=>new RequestBodyError(400,'Could not read request body.')
const oversized=()=>new RequestBodyError(413,'Request too large.')

export const readBody=Effect.fn('http.readBody')(function*(request:BodyRequest,maximum:number,duration:Duration.Input='8 seconds'){
  if(Number(request.headers.get('content-length')??0)>maximum)
    return yield* Effect.fail(oversized())
  const body=request.body
  if(!body)return ''
  return yield* Effect.acquireUseRelease(
    Effect.try({try:()=>body.getReader(),catch:unreadable}),
    reader=>Effect.gen(function*(){
      const decoder=new TextDecoder()
      let size=0,text=''
      for(;;){
        const chunk=yield* Effect.tryPromise({try:()=>reader.read(),catch:unreadable})
        if(chunk.done)break
        // Count bytes before decoding or retaining the next chunk. A declared
        // length is only an early filter for the actual streamed body.
        if(chunk.value.byteLength>maximum-size)return yield* Effect.fail(oversized())
        size+=chunk.value.byteLength
        text+=decoder.decode(chunk.value,{stream:true})
      }
      return text+decoder.decode()
    }).pipe(Effect.timeout(duration),Effect.mapError(error=>error instanceof RequestBodyError?error:
      new RequestBodyError(408,'Request body timed out.'))),
    // Cancelling the reader also stops a pending read after interruption.
    // A broken source's cancellation must not hold this finalizer forever.
    reader=>Effect.tryPromise({try:()=>reader.cancel(),catch:unreadable}).pipe(
      Effect.timeout(100),Effect.ignore,Effect.ensuring(Effect.sync(()=>reader.releaseLock())))
  )
})
