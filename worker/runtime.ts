import * as Effect from 'effect/Effect'

// The Worker entrypoints own the only Promise runtime in workerd.
export const workerTask=<A,E>(program:Effect.Effect<A,E>)=>Effect.runPromise(program)
