import {isDeepStrictEqual} from 'node:util'
import * as S from 'effect/Schema'
import {versionId} from '../../shared/pipeline.ts'

const imageName='branchline-linux'
const slot=S.Struct({
  accountId:S.String,applicationId:versionId,applicationName:S.Literal(imageName),
  durableObjects:S.Struct({namespaceId:S.NonEmptyString}),maxInstances:S.Literal(2),version:S.Number,
  configuration:S.Struct({image:S.NonEmptyString}),
  hash:S.Struct({digest:S.String.check(S.isPattern(/^sha256:[a-f0-9]{64}$/))})
})
const application=S.Struct({success:S.Literal(true),result:S.Struct({
  account_id:S.String,id:versionId,name:S.Literal(imageName),version:S.Number,max_instances:S.Literal(2),
  durable_objects:S.Struct({namespace_id:S.NonEmptyString}),active_rollout_id:S.optional(S.NullOr(S.String)),
  configuration:S.Struct({image:S.NonEmptyString})
})})
type Slot=typeof slot.Type


export function rolloutStatus(target:Slot,data:unknown){
  if(!S.is(application)(data))return 'invalid'
  const app=data.result
  if(app.account_id!==target.accountId||app.id!==target.applicationId||
    app.durable_objects.namespace_id!==target.durableObjects.namespaceId||app.version<target.version)return 'invalid'
  if(app.active_rollout_id)return 'pending'
  return app.configuration.image.endsWith('@'+target.hash.digest)?'ready':'mismatch'
}

// A slow rollout can outlast Alchemy's observation window. Only accept a
// version advance to the published digest on an otherwise identical Slot.
// Compare persisted JSON shapes, since the provider omits undefined fields.
export function finishedRollout(before:unknown,after:unknown){
  if(!S.is(slot)(before)||!S.is(slot)(after)||after.version<=before.version||
    !after.configuration.image.endsWith('@'+before.hash.digest)||
    after.configuration.image===before.configuration.image)return false
  const expected={...before,version:after.version,configuration:{...before.configuration,image:after.configuration.image}}
  const persisted=(value:unknown)=>JSON.parse(JSON.stringify(value)) as unknown
  return isDeepStrictEqual(persisted(expected),persisted(after))
}
