import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {currentDeployment,projectSettings,soleVersion} from '../shared/project-target'
import {releaseMarker,type Ticket} from '../shared/pipeline'

// Alchemy may return the previous version while the Worker propagates.
// Read the traffic assignment and marker independently. Studio will also
// check its runtime version, bound namespace, Git binding and stored digest.
export const servingStudio=Effect.fn('ci.servingStudio')(function*(account:string,token:string,run:Ticket,artifact:string){
  const read=Effect.fn('ci.readServingState')(function*(path:string){
    const url='https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/scripts/branchline-studio/'+path
    const res=yield* Effect.tryPromise({try:signal=>fetch(url,{signal,redirect:'manual',
      headers:{Authorization:'Bearer '+token}}),catch:()=>Error('Cloudflare status unavailable.')})
    if(!res.ok)return yield* Effect.fail(Error('Cloudflare refused the readback.'))
    return yield* Effect.tryPromise({try:()=>res.json(),catch:()=>Error('Invalid Cloudflare status.')})
  })
  const [traffic,settings]=yield* Effect.all([
    read('deployments').pipe(Effect.flatMap(S.decodeUnknownEffect(currentDeployment))),
    read('settings').pipe(Effect.flatMap(S.decodeUnknownEffect(projectSettings)))
  ],{concurrency:2})
  const id=soleVersion(traffic)
  const exact=(name:string,value:string)=>{
    const matches=settings.result.bindings.filter(b=>b.name===name)
    return matches.length===1&&matches[0].type==='plain_text'&&matches[0].text===value
  }
  if(!id||!exact('BRANCHLINE_RELEASE',releaseMarker(run))||!exact('BRANCHLINE_BUNDLE_SHA256',artifact))
    return yield* Effect.fail(Error('Cloudflare is not serving this release at 100%.'))
  return id
},task=>task.pipe(Effect.timeout('8 seconds')))
