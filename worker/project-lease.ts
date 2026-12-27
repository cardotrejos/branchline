import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import type {ProjectReply} from '../shared/project-ci'

export class BuildLeaseEnded extends Data.TaggedError('BuildLeaseEnded')<{}> {}

// A command can run for minutes without reporting progress. Race the whole
// build inside its slot so an expired lease interrupts the command and waits
// for its finalizers. An unavailable poll grants no authority to finish a stage
// or publish output. Those decisions still require separate Studio checks.
export const withBuildLease=Effect.fn('ci.project.lease')(function*<A,E,R>(
  build:Effect.Effect<A,E,R>,read:Effect.Effect<ProjectReply,Error>){
  const watch=Effect.gen(function*(){
    for(;;){
      yield* Effect.sleep('10 seconds')
      // A pending push can require Studio's bounded 20-second GitHub read.
      const reply=yield* read.pipe(Effect.timeout('25 seconds'),Effect.orElseSucceed(()=>null))
      if(reply&&reply.status!=='ok')return yield* Effect.fail(new BuildLeaseEnded())
    }
  })
  return yield* Effect.raceFirst(build,watch)
})
