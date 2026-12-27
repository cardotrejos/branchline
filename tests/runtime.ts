import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as Effect from 'effect/Effect'
import * as Result from 'effect/Result'
import {strict as assert} from 'node:assert'

// Node's test runner and Playwright expect a promise from a test callback.
export const suite=<A,E>(program:Effect.Effect<A,E>)=>NodeRuntime.runMain(program)
export const run=<A,E>(program:Effect.Effect<A,E>)=>Effect.runPromise(program)
export const step=<A>(invoke:(signal:AbortSignal)=>PromiseLike<A>)=>Effect.tryPromise({
  try:invoke,catch:error=>error instanceof Error?error:Error('Test operation failed.',{cause:error})
})
export function rejects<A,E>(task:Effect.Effect<A,E>,pattern:RegExp){
  return Effect.gen(function*(){
    const result=yield* Effect.result(task)
    assert.ok(Result.isFailure(result),'Expected the operation to fail')
    assert.match(String(result.failure),pattern)
  })
}
