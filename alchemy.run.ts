import {join} from 'node:path'
import * as Alchemy from 'alchemy'
import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import {workerName} from './infra/target.ts'

// One isolated stack per recovery install. Declaring an existing Studio class
// preserves its SQLite namespace during the transition from Wrangler.
export default Alchemy.Stack('Branchline',{
  providers:Cloudflare.providers(),
  state:Alchemy.localState()
},Effect.gen(function*(){
  const stage=yield* Alchemy.Stage
  const name=yield* workerName(stage).pipe(Effect.orDie)
  const publicKey=yield* Config.String('BRANCHLINE_PUBLIC_KEY')
  const vault=Redacted.make(yield* Config.String('BRANCHLINE_GITHUB_VAULT_KEY'))
  const vaultId=yield* Config.String('BRANCHLINE_GITHUB_VAULT_ID')
  const artifact=yield* Config.String('BRANCHLINE_BUNDLE_SHA256')
  const root=yield* Config.String('BRANCHLINE_BUNDLE_DIR')
  const worker=yield* Cloudflare.Worker('Studio',{
    name,main:join(root,'.output/worker/index.js'),bundle:false,
    compatibility:{date:'2026-12-01',flags:['nodejs_compat']},
    workersDev:{enabled:true,previewsEnabled:false},
    observability:{enabled:false},
    assets:{directory:join(root,'dist'),runWorkerFirst:true,notFoundHandling:'single-page-application'},
    env:{
      GITHUB_VAULT_KEY:vault,
      GITHUB_VAULT_ID:vaultId,
      OWNER_KEY:publicKey,BRANCHLINE_BUNDLE_SHA256:artifact,
      STUDIO:Cloudflare.DurableObject('Studio'),
      CF_VERSION_METADATA:Cloudflare.VersionMetadata(),
      BRANCHLINE_INSTALL:'cli-v1'
    }
  }).pipe(Alchemy.AdoptPolicy.adopt(stage==='production'),Alchemy.RemovalPolicy.protect())
  return {url:worker.url,version:worker.versionId}
}))
