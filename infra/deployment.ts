import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'

export interface Target {stage:string;publicKey:string;git:boolean;artifact:string}
export interface Release {url:string;version:string;deployer:'alchemy'}

// CI depends on an immutable version and a signed health check. Cloud provider
// SDKs, state, credentials and adoption policy stay in the deployment adapter.
export class Deployment extends Context.Service<Deployment,{
  readonly apply:(target:Target)=>Effect.Effect<Release|undefined,Error>
}>()('branchline/Deployment') {}
