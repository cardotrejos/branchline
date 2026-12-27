import * as S from 'effect/Schema'
import {engine} from './refresh'
import {githubId} from './github-api'

// A null scope covers everything. An empty set preserves unmodified evidence.
// Store only identifiers needed to re-read GitHub and the receipt time.
const focus=S.Struct({
  event:S.String,received:S.Number,
  runs:S.NullOr(S.Array(githubId)),
  heads:S.NullOr(S.Array(S.String.check(S.isPattern(/^[0-9a-f]{40}$/))))
})
export type Focus=typeof focus.Type
export type Invalidation={event:string;received:number;run?:number;heads:string[]}
export const decodeFocus=S.decodeUnknownSync(S.fromJsonString(focus))
const union=<T>(a:readonly T[],b:readonly T[])=>Array.from(new Set([...a,...b]))

// Rechecking the incoming message before merging matters. A job without a
// run ID must widen the scope even if a previous job supplied its own ID.
export function mergeFocus(prior:{mask:number;plan:string|null}|undefined,history:boolean,next?:Invalidation):Focus|null{
  const old=prior?.plan?decodeFocus(prior.plan):null
  if(!next)return old?{...old,heads:null,runs:history?null:old.runs}:null
  const {event,received,run,heads}=next
  const single=engine.githubFocus(event,Number(!!run),heads.length)
  const ids=union(old?.runs??[],run?[run]:[])
  const shas=union(old?.heads??[],heads)
  const combined=engine.githubFocus(event,ids.length,shas.length)
  // No plan on a pre-existing task means a scan or a pre-upgrade task.
  const allRuns=!!(prior&&prior.mask&2)&&!old?.runs
  const allHeads=!!prior&&!old?.heads
  return {event,received,
    runs:!allRuns&&single.runs&&combined.runs?ids:null,
    heads:!allHeads&&single.heads&&combined.heads?shas:null}
}
