import {strict as assert} from 'node:assert'
import {test} from 'node:test'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Result from 'effect/Result'
import {readBody,RequestBodyError} from '../worker/request-body.ts'
import {run,step} from './runtime.ts'

const encoder=new TextEncoder()
const request=(body:ReadableStream<Uint8Array>|null,length?:string)=>new Request('https://example.invalid/',{
  method:'POST',body,...{duplex:'half'},headers:length===undefined?{}:{'content-length':length}
})
function streamed(chunks:Uint8Array[],length?:string){
  let reads=0,cancelled=0
  const body=new ReadableStream<Uint8Array>({
    pull(controller){
      const chunk=chunks[reads++]
      if(chunk)controller.enqueue(chunk)
      else controller.close()
    },
    cancel(){cancelled++}
  },{highWaterMark:0})
  return {body,req:request(body,length),reads:()=>reads,cancelled:()=>cancelled}
}
const failsWith=(task:Effect.Effect<string,unknown>,status:number)=>Effect.gen(function*(){
  const result=yield* Effect.result(task)
  assert.ok(Result.isFailure(result),'Expected request body rejection')
  assert.ok(result.failure instanceof RequestBodyError,'Expected a typed request body error')
  assert.equal(result.failure.status,status)
})

test('request bodies without Content-Length stop at the first excess byte',()=>run(Effect.gen(function*(){
  const input=streamed(['1234','5','unread tail'].map(value=>encoder.encode(value)))
  yield* failsWith(readBody(input.req,4),413)
  assert.equal(input.reads(),2)
  assert.equal(input.cancelled(),1)
  assert.equal(input.body.locked,false)
})))

test('a falsely small Content-Length cannot bypass the actual byte limit',()=>run(Effect.gen(function*(){
  const input=streamed([encoder.encode('12345'),encoder.encode('unread tail')],'1')
  yield* failsWith(readBody(input.req,4),413)
  assert.equal(input.reads(),1)
  assert.equal(input.cancelled(),1)
  assert.equal(input.body.locked,false)
})))

test('multibyte text is limited by encoded bytes rather than characters',()=>run(Effect.gen(function*(){
  const input=streamed([encoder.encode('ééé')])
  yield* failsWith(readBody(input.req,4),413)
  assert.equal(input.cancelled(),1)
  assert.equal(input.body.locked,false)
})))

test('exact byte limits preserve split UTF-8, BOM and malformed-byte text semantics',()=>run(Effect.gen(function*(){
  for(const bytes of [encoder.encode('é🦊'),new Uint8Array([239,187,191,97,240,159,166,138,255,195])]){
    const chunks=Array.from(bytes,value=>new Uint8Array([value]))
    const input=streamed(chunks,String(bytes.byteLength))
    const expected=yield* step(()=>new Response(Uint8Array.from(bytes)).text())
    assert.equal(yield* readBody(input.req,bytes.byteLength),expected)
    assert.equal(input.reads(),bytes.byteLength+1)
    assert.equal(input.body.locked,false)
  }
})))

test('a declared oversized request is rejected before any body read',()=>run(Effect.gen(function*(){
  const input=streamed([encoder.encode('small')],'5')
  yield* failsWith(readBody(input.req,4),413)
  assert.equal(input.reads(),0)
  assert.equal(input.body.locked,false)
})))

test('a missing request body is empty',()=>run(Effect.gen(function*(){
  assert.equal(yield* readBody(request(null),0),'')
})))

test('stream read errors are typed and release the owned reader',()=>run(Effect.gen(function*(){
  let reads=0
  const body=new ReadableStream<Uint8Array>({
    pull(controller){reads++;controller.error(Error('private transport detail'))}
  },{highWaterMark:0})
  yield* failsWith(readBody(request(body),4),400)
  assert.equal(reads,1)
  assert.equal(body.locked,false)
})))

test('a non-ending request times out, cancels its read and releases the reader',{timeout:2000},()=>run(Effect.gen(function*(){
  let cancelled=0
  const body=new ReadableStream<Uint8Array>({cancel(){cancelled++}},{highWaterMark:0})
  yield* failsWith(readBody(request(body),4,10).pipe(Effect.timeout(500)),408)
  assert.equal(cancelled,1)
  assert.equal(body.locked,false)
})))

test('external Effect interruption cancels the pending read and releases its reader',{timeout:2000},()=>run(Effect.gen(function*(){
  let cancelled=0,reads=0
  const body=new ReadableStream<Uint8Array>({pull(){reads++},cancel(){cancelled++}},{highWaterMark:0})
  const fiber=yield* Effect.forkChild(readBody(request(body),4))
  yield* Effect.sleep(5)
  assert.equal(reads,1)
  yield* Fiber.interrupt(fiber)
  const exit=yield* Fiber.await(fiber)
  assert.ok(Exit.isFailure(exit)&&Cause.hasInterruptsOnly(exit.cause))
  assert.equal(cancelled,1)
  assert.equal(body.locked,false)
})))

test('cleanup stays bounded when the stream cancellation never settles',{timeout:2000},()=>run(Effect.gen(function*(){
  let cancelled=0,reads=0
  const stalled=new ReadableStream<Uint8Array>().getReader()
  const body=new ReadableStream<Uint8Array>({
    pull(controller){
      if(++reads===1)controller.enqueue(encoder.encode('12345'))
      else controller.close()
    },
    cancel(){cancelled++;return stalled.closed}
  },{highWaterMark:0})
  yield* failsWith(readBody(request(body),4).pipe(Effect.timeout(500)),413)
  assert.equal(reads,1)
  assert.equal(cancelled,1)
  assert.equal(body.locked,false)
  yield* step(()=>stalled.cancel())
  stalled.releaseLock()
})))
