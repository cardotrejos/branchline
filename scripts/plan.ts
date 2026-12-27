import * as Effect from 'effect/Effect'
import {reconcile} from '../infra/cloudflare.ts'
import {publicValue} from './owner.ts'
import {runCli} from './runtime.ts'
import {releaseDigest} from './artifact.ts'

runCli(Effect.gen(function*(){
  if(process.argv.includes('--runner'))return yield* Effect.fail(Error('Personal installations do not provision runners.'))
  const publicKey=yield* publicValue()
  const artifact=yield* releaseDigest()
  if(!artifact)return yield* Effect.fail(Error('Build the release before planning.'))
  yield* reconcile({stage:'production',publicKey,artifact,git:false},false)
}))
