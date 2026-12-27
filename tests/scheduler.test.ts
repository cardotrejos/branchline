import {strict as assert} from 'node:assert'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import {createEngine,executePlan} from '../shared/engine.ts'
import {run} from './runtime.ts'

const engine=createEngine(new WebAssembly.Module(readFileSync('shared/engine.wasm')))

test('all retry seeds and completion orders reserve each runnable job exactly once',()=>{
  for(const flow of ['verify','repository'] as const){
    for(let goals=0;goals<64;goals++){
      const plan=engine.plan(flow,goals)
      const states=new Set<number>()
      for(let prior=0;prior<64;prior++){
        const reusable=plan&prior&~engine.invalidate(flow,plan&~prior)&31
        states.add(engine.advance(flow,goals,reusable,0,0))
      }
      // Set iteration also visits newly discovered successors.
      for(const state of states){
        const send=(code:0|1|2|3,i=0)=>engine.advance(flow,goals,state,code,i)
        const passed=state&63,failed=state>>>6&63,running=state>>>12&63
        assert.equal((passed&failed)|(passed&running)|(failed&running),0)
        assert.equal((passed|failed|running)&~plan,0)
        assert.equal(running,engine.ready(flow,goals,passed,failed))
        if(!running)assert.ok(failed!==0||passed===plan)
        assert.equal(send(0),state)
        const stopped=send(3)
        assert.equal(stopped,(state&4095)|(1<<18))
        for(let i=0;i<7;i++)for(const code of [1,2] as const){
          assert.equal(engine.advance(flow,goals,stopped,code,i),stopped)
          const bit=1<<i
          const next=send(code,i)
          if(!(running&bit)){assert.equal(next,state);continue}
          assert.equal(next&63,passed|(code===1?bit:0))
          assert.equal(next>>>6&63,failed|(code===2?bit:0))
          assert.equal(engine.advance(flow,goals,next,1,i),next)
          assert.equal(engine.advance(flow,goals,next,2,i),next)
          states.add(next)
        }
      }
    }
  }
})

test('preview can finish with type checks paused, only the gate waits', {timeout:4000},()=>run(Effect.gen(function*(){
  const release=yield* Deferred.make<void>()
  const preview=yield* Deferred.make<void>()
  const starts:number[]=[]
  const task=executePlan(engine,'verify',step=>Effect.gen(function*(){
    starts.push(step)
    if(step===1)yield* Deferred.await(release)
    if(step===4)yield* Deferred.succeed(preview,undefined)
    return {ok:true,detail:'ok'}
  }))
  const fiber=yield* Effect.forkChild(task)
  yield* Deferred.await(preview).pipe(Effect.timeout(2500))
  assert.ok(!starts.includes(5))
  yield* Deferred.succeed(release,undefined)
  const result=yield* Fiber.join(fiber)
  assert.equal(starts.at(-1),5)
  assert.ok(result.every(job=>job.state==='passed'))
})))

test('a self-interrupted child ends the attempt and releases active siblings', {timeout:4000},()=>run(Effect.gen(function*(){
  const ready=yield* Deferred.make<void>()
  const released:number[]=[]
  const task=executePlan(engine,'verify',step=>Effect.gen(function*(){
    if(step===0)return {ok:true,detail:'ok'}
    if(step===1){
      yield* Deferred.await(ready)
      return yield* Effect.interrupt
    }
    yield* Deferred.succeed(ready,undefined)
    return yield* Effect.never
  }).pipe(Effect.ensuring(Effect.sync(()=>{released.push(step)}))))
  const result=yield* Effect.exit(task.pipe(Effect.timeout(2500)))
  assert.ok(Exit.isFailure(result)&&Cause.hasInterruptsOnly(result.cause))
  assert.deepEqual(released.sort(),[0,1,2])
})))
