import * as S from 'effect/Schema'

// Browser-visible configuration is restricted to a public App slug, sync
// counters and timestamps. The manifest handshake returns no App credential.
export const githubSlug=S.String.check(S.isPattern(/^[a-zA-Z0-9-]{1,100}$/))
export const appRegistration=S.Struct({
  state:S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{43}$/)),
  manifest:S.String.check(S.isMaxLength(8192))
})
// Publish only available sign-in methods and enrollment readiness. The registration slug and
// last successful use are available exclusively in authenticated settings.
export const signInMethods=S.Struct({github:S.Boolean,setup:S.optional(S.Literals(['ready','missing','used']))})
export const githubAccess=S.Struct({
  available:S.Boolean,slug:S.NullOr(githubSlug),lastUsed:S.NullOr(S.String)
})
export type GithubAccess=typeof githubAccess.Type
export const githubStart=S.Struct({next:S.String.check(S.isMaxLength(4096))})
export const githubAuthorization=S.Struct({
  authorize:S.String.check(S.isPattern(/^https:\/\/github\.com\/login\/oauth\/authorize\?/))
})
const count=S.Number.check(S.isInt(),S.isGreaterThanOrEqualTo(0))
const time=S.NullOr(S.String)
// Credential IDs are public handles. Key material and counters stay in the Worker.
export const passkeyAccess=S.Struct({
  passkeys:S.Array(S.Struct({id:S.String,created:S.String,lastUsed:time})),
  verified:S.Boolean,github:S.Boolean,removable:S.Boolean,otherSessions:count,setup:signInMethods.fields.setup
})
export type PasskeyAccess=typeof passkeyAccess.Type
export const passkeyRemoval=S.Struct({id:S.String.check(S.isMinLength(1),S.isMaxLength(2048))})
export const sessionsEnded=S.Struct({ended:count})
export const githubConnection=S.Struct({
  phase:S.Literals(['unavailable','setup','registered','connected','suspended','removed']),
  owner:S.NullOr(S.String),slug:S.NullOr(githubSlug),
  installed:S.NullOr(count),selection:S.NullOr(S.Literals(['all','selected'])),
  pending:count,parked:count,delivered:count,duplicates:count,
  lastDelivery:time,lastEvent:S.NullOr(S.String),lastSweep:time,nextSweep:time,
  recovery:S.optional(S.Struct({checked:time,next:time,rechecks:count,error:S.NullOr(S.String)})),
  lastApplied:S.optional(S.Struct({event:S.String,at:S.String,ms:count})),
  error:S.NullOr(S.String),retryAt:time
})
export type GithubConnection=typeof githubConnection.Type
export const syncRequest=S.Struct({full:S.optional(S.Boolean)})
