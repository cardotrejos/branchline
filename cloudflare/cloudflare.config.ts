import {bindings,defineConfig,exports} from 'cf/config'
import * as Option from 'effect/Option'

// Only watch mode builds from source. Verification serves the exact release modules.
export default defineConfig(({mode})=>{
  const target=Option.getOrElse(Option.fromUndefinedOr(mode),()=>'preview')
  if(target!=='preview'&&target!=='watch'&&target!=='personal')throw Error('Unknown Branchline Worker mode.')
  const name='branchline-oss'
  return {worker:{
    name,
    compatibilityDate:'2026-12-01',
    compatibilityFlags:['nodejs_compat'],
    entrypoint:target==='watch'?'../worker/index.ts':'../.output/worker/index.js',
    workersDev:true,
    previewUrls:false,
    observability:{enabled:false},
    assets:{notFoundHandling:'single-page-application',runWorkerFirst:true},
    env:{
      ...(target==='personal'?{}:{REPOS:bindings.artifacts({namespace:'default',dev:{remote:false}})}),
      STUDIO:bindings.durableObject({worker:name,exportName:'Studio'}),
      CF_VERSION_METADATA:bindings.versionMetadata(),
      ASSETS:bindings.assets(),
    },
    exports:{Studio:exports.durableObject({storage:'sqlite'})},
  }}
})
