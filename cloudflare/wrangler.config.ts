import {defineWranglerConfig} from 'wrangler/experimental-config'
import * as Option from 'effect/Option'

export default defineWranglerConfig(({mode})=>{
  const watch=Option.contains(Option.fromUndefinedOr(mode),'watch')
  return {
    assetsDirectory:watch?'../.branchline/web':'../dist',
    types:{generate:false},
    ...(!watch&&{
      noBundle:true,
      findAdditionalModules:true,
      baseDir:'../.output/worker',
      rules:[{type:'CompiledWasm' as const,globs:['**/*.wasm'],fallthrough:false}],
    }),
  }
})
