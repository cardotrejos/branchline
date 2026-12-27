import * as Effect from 'effect/Effect'
import {checkEffects} from './effect-policy.ts'
import {runCli} from './runtime.ts'

runCli(checkEffects.pipe(Effect.withSpan('ci.effectPolicy')))
