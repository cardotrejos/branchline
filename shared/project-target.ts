import * as S from 'effect/Schema'
import {sha256,versionId,releaseMarker} from './pipeline.ts'
import {projectTarget,type ProjectTicket} from './project-ci.ts'

export const projectStack='BranchlineProject'
export const projectStage=(run:ProjectTicket)=>run.projectId
export const currentDeployment=S.Struct({success:S.Literal(true),result:S.Struct({
  deployments:S.Array(S.Struct({versions:S.Array(S.Struct({version_id:versionId,percentage:S.Number}))}))
})})
export const projectAddress=S.Struct({success:S.Literal(true),result:S.Struct({
  enabled:S.Literal(true),previews_enabled:S.Literal(false)
})})
export const projectSettings=S.Struct({success:S.Literal(true),result:S.Struct({
  bindings:S.Array(S.Struct({name:S.String,type:S.String,text:S.optional(S.String)}))
})})
export const soleVersion=(data:typeof currentDeployment.Type)=>{
  const versions=data.result.deployments[0]?.versions
  return versions?.length===1&&versions[0].percentage===100?versions[0].version_id:null
}

type Setting={name:string;type:string;text?:string}
export function managedProject(bindings:readonly Setting[],account:string,run:ProjectTicket,artifact?:string){
  const expected:Record<string,string>={
    ALCHEMY_CLOUDFLARE_ACCOUNT_ID:account,ALCHEMY_PHASE:'runtime',ALCHEMY_STACK_NAME:projectStack,
    ALCHEMY_STAGE:projectStage(run),ALCHEMY_WORKER_NAME:projectTarget(run.projectId),BRANCHLINE_PROJECT:run.projectId
  }
  const values=new Map(bindings.map(b=>[b.name,b]))
  if(!Object.entries(expected).every(([key,value])=>values.get(key)?.type==='plain_text'&&values.get(key)?.text===value))return false
  const digest=values.get('BRANCHLINE_BUNDLE_SHA256'),release=values.get('BRANCHLINE_RELEASE')
  const assets=values.get('ASSETS')
  if(digest?.type!=='plain_text'||!S.is(sha256)(digest.text)||release?.type!=='plain_text'||
    !/^cloud-[0-9a-f-]{36}:[0-9a-f]{40}$/.test(release.text??'')||assets&&assets.type!=='assets')return false
  if(artifact&&(digest.text!==artifact||release.text!==releaseMarker(run)||!!assets!==(run.recipe.deploy==='static')))return false
  return bindings.length===values.size&&values.size===Object.keys(expected).length+2+Number(!!assets)
}
