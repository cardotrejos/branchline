import {strict as assert} from 'node:assert'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Result from 'effect/Result'
import * as TestClock from 'effect/testing/TestClock'
import {createEngine,executePlan} from '../shared/engine.ts'
import {BuildLeaseEnded,withBuildLease} from '../worker/project-lease.ts'
import {run} from './runtime.ts'

const engine=createEngine(new WebAssembly.Module(readFileSync('shared/engine.wasm')))

test('losing the build lease interrupts a busy job and waits for cleanup before returning',()=>run(Effect.gen(function*(){
  const calls:string[]=[]
  const build=executePlan(engine,'project',i=>Effect.gen(function*(){
    calls.push('step '+i)
    if(i===2)return yield* Effect.never.pipe(Effect.onInterrupt(()=>Effect.sync(()=>{calls.push('kill')})))
    return {ok:true,detail:'passed'}
  })).pipe(Effect.ensuring(Effect.sync(()=>{calls.push('released')})))
  let polls=0
  const read=Effect.suspend(()=>{
    polls++
    if(polls===1)return Effect.fail(Error('Temporary RPC failure'))
    if(polls===2)return Effect.never
    return Effect.succeed({status:polls===3?'ok':'superseded'} as const)
  })
  const result=yield* Effect.forkChild(Effect.result(withBuildLease(build,read)))
  yield* TestClock.adjust('64 seconds')
  assert.equal(polls,3)
  assert.deepEqual(calls,['step 0','step 1','step 2'])
  yield* TestClock.adjust('1 second')
  const exit=yield* Fiber.join(result)
  assert.ok(Result.isFailure(exit)&&exit.failure instanceof BuildLeaseEnded)
  assert.deepEqual(calls,['step 0','step 1','step 2','kill','released'])
  yield* TestClock.adjust('1 minute')
  assert.equal(polls,4)
}).pipe(Effect.provide(TestClock.layer()))))

test('completed builds stop polling and keep the original result',()=>run(Effect.gen(function*(){
  let polls=0
  const read=Effect.sync(()=>{polls++;return {status:'ok'} as const})
  const result=yield* Effect.forkChild(withBuildLease(Effect.as(Effect.sleep('11 seconds'),'done'),read))
  yield* TestClock.adjust('1 minute')
  assert.equal(yield* Fiber.join(result),'done')
  assert.equal(polls,1)
}).pipe(Effect.provide(TestClock.layer()))))
