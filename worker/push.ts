import * as S from 'effect/Schema'
import {repository,production,gitSha} from '../shared/pipeline.ts'

// Keep only routing data. A push notification is a hint. The authoritative
// revision is always read from the pinned Artifacts binding, never a payload.
export const mainPush=S.Struct({
  type:S.Literal('cf.artifacts.repo.pushed'),
  // Direct Workflows supply namespace and repoName. The subscription
  // envelope also includes the source type when delivered through Queues.
  source:S.Struct({type:S.optional(S.Literal('artifacts.repo')),namespace:S.Literal('default'),repoName:S.Literal(repository)}),
  payload:S.Struct({ref:S.Literal('refs/heads/'+production),after:gitSha})
})
