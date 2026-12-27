import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'

const denied=S.Struct({error:S.Literal('Sign in to open this workspace.')})
class AccessError extends Error {}
export const probe=Effect.fn('ci.probe')(function*(origin:string,path:string){
  // Inspect the first response. Never follow a redirect to a login page or
  // accept a challenge issued by a different route as evidence of privacy.
  const response=yield* Effect.tryPromise({
    try:signal=>fetch(origin+'/api/'+path,{signal,redirect:'manual'}),
    catch:()=>new AccessError('Could not reach the public Studio route for '+path+'.')
  })
  if(response.status!==401){
    const body=response.body
    if(body)yield* Effect.tryPromise(()=>body.cancel()).pipe(Effect.ignore)
    return yield* Effect.fail(new AccessError('Expected private access for '+path+' but received HTTP '+response.status+'.'))
  }
  const unexpected=()=>new AccessError('Unexpected access response for '+path+'.')
  const result=yield* Effect.tryPromise({try:()=>response.json(),catch:unexpected})
  yield* S.decodeUnknownEffect(denied,{onExcessProperty:'error'})(result).pipe(Effect.mapError(unexpected))
},task=>task.pipe(Effect.timeout('8 seconds')))
