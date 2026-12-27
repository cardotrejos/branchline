import * as S from 'effect/Schema'
import {workflows} from './engine.ts'
import {jobSchema,type Job} from './model.ts'
import {branchRef,cloudId,gitSha,sha256,versionId} from './pipeline.ts'

export const githubProjectId=S.String.check(S.isPattern(/^gh-[1-9]\d{0,15}$/),
  S.makeFilter(value=>Number.isSafeInteger(Number(value.slice(3)))))
export const projectTarget=(id:string)=>'bl-'+id
export const publicTarget=S.String.check(S.isPattern(/^https:\/\/bl-gh-[1-9]\d{0,15}\.[a-z0-9-]+\.workers\.dev$/))
const relative=S.String.check(S.isMaxLength(180),S.isPattern(/^[a-zA-Z0-9_@-][a-zA-Z0-9_@.-]*(?:\/[a-zA-Z0-9_@-][a-zA-Z0-9_@.-]*)*$/))
export const directory=S.Union([S.Literal(''),relative])
const command=S.String.check(S.isMaxLength(400),S.makeFilter(v=>!!v.trim()&&!/[\x00-\x1f\x7f]/.test(v)))
export const delivery=S.Literals(['off','static','worker'])
export const leaseSeconds=16*60
const natural=S.Number.check(S.isInt(),S.isGreaterThanOrEqualTo(0))
export const minuteLimit=natural.check(S.isBetween({minimum:leaseSeconds/60,maximum:1440}))
export const recipe=S.Struct({
  dailyMinutes:S.optional(minuteLimit),
  directory,install:S.Union([S.Literal(''),command]),test:command,build:command,
  onPush:S.Boolean,deploy:delivery,output:directory,checkBranch:S.optional(branchRef),review:S.optional(S.Boolean),reuse:S.optional(S.Boolean)
}).check(S.makeFilter(v=>!v.reuse||!!v.review),S.makeFilter(v=>!v.review||v.deploy!=='off'),S.makeFilter(v=>!v.checkBranch||v.onPush),S.makeFilter(v=>v.deploy==='off'?!v.output:v.deploy==='worker'?/\.m?js$/.test(v.output):!!v.output))
export type Recipe=typeof recipe.Type
export const projectRequest=S.Union([
  S.Struct({kind:S.Literal('register'),projectId:githubProjectId}),
  S.Struct({kind:S.Literal('decide'),projectId:githubProjectId,revision:versionId,id:cloudId,
    review:versionId,artifact:sha256,decision:S.Literals(['approve','reject'])}),
  S.Struct({kind:S.Literal('reconcile'),projectId:githubProjectId,id:cloudId}),
  S.Struct({kind:S.Literal('inspect'),projectId:githubProjectId,directory}),
  S.Struct({kind:S.Literal('enable'),projectId:githubProjectId,recipe,revision:S.NullOr(versionId),
    branch:S.NonEmptyString,sha:gitSha,installation:S.Number,publish:S.NullOr(S.String)}),
  S.Struct({kind:S.Literals(['pause','run']),projectId:githubProjectId,revision:versionId,retryOf:S.optional(cloudId)})
])
export type ProjectRequest=typeof projectRequest.Type
export const capacitySummary=S.Struct({
  usedSeconds:natural,reservedSeconds:natural,limitSeconds:S.NullOr(natural),starts:natural,
  waiting:natural,active:natural,oldestMs:natural,projectWaiting:natural,projectOldestMs:natural,held:S.Boolean,resetAt:S.String
})
export type CapacitySummary=typeof capacitySummary.Type
export const projectSummary=S.Struct({
  capacity:S.optional(capacitySummary),
  available:S.Boolean,connected:S.Boolean,runner:S.Boolean,deployer:S.Boolean,
  configured:S.NullOr(S.Struct({revision:versionId,enabled:S.Boolean,branch:S.String,recipe,
    error:S.NullOr(S.String),target:S.NullOr(publicTarget)}))
})
export type ProjectSummary=typeof projectSummary.Type
export const managerCommand=(manager:string)=>manager==='bun'?'npx --yes bun@1.3.5':
  manager==='pnpm'||manager==='yarn'?'corepack '+manager:'npm'
export const discovery=S.Struct({
  manager:S.Literals(['npm','pnpm','yarn','bun','html','Blood','Elixir','Python','Go','Make','custom']),scripts:S.Array(S.String),
  install:S.String,test:S.String,build:S.String,directory
})
export type Discovery=typeof discovery.Type
export const inspection=S.Struct({
  installUrl:S.NullOr(S.String.check(S.isPattern(/^https:\/\/github\.com\/(?:apps\/[a-z0-9-]+\/installations\/new\?state=gh-\d+|settings\/installations\/[1-9]\d*)$/))),
  selected:S.NullOr(S.Struct({sha:gitSha,installation:S.Number,suggestion:discovery}))
})
export type Inspection=typeof inspection.Type
export const changeResult=S.Struct({runId:S.NullOr(cloudId),attempt:S.Number})
export const projectStages=(deploy:Recipe['deploy'])=>deploy==='off'?workflows.project:
  [...workflows.project,'Deploy with Alchemy','Verify production'] as const
export const projectJobs=(deploy:Recipe['deploy']):Job[]=>projectStages(deploy).map(name=>({name,state:'queued',duration:null,steps:[]}))

// Only the runner receives tickets. The public API accepts a project ID,
// never a Git remote, a provider name, a credential or executable IaC.
const component=S.String.check(S.isPattern(/^[a-zA-Z0-9_.-]{1,100}$/),S.makeFilter(v=>v!=='.'&&v!=='..'))
export const projectTicket=S.Struct({id:cloudId,projectId:githubProjectId,revision:versionId,
  sha:gitSha,owner:component,name:component,branch:S.NonEmptyString,recipe,
  previous:S.NullOr(versionId)})
export type ProjectTicket=typeof projectTicket.Type
export const projectReceipt=S.Struct({artifact:sha256,version:versionId,url:publicTarget})
export type ProjectReceipt=typeof projectReceipt.Type
export const maxArtifactBytes=5*1024*1024
export const assetName=S.String.check(S.isMaxLength(240),
  S.isPattern(/^(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/),
  S.makeFilter(v=>!/(?:^|\/)(?:node_modules|_worker\.js|_routes\.json|_headers|_redirects|wrangler\.[^/]+|cloudflare\.config\.ts|package(?:-lock)?\.json)(?:\/|$)|\.(?:pem|env|key|pfx|map|p12|crt|sqlite|sql)$/i.test(v)))
export const projectPayload=S.Struct({artifact:sha256,files:S.Array(S.Struct({
  path:assetName,body:S.String.check(S.isMaxLength(7_000_000),S.isPattern(/^[A-Za-z0-9+/]*={0,2}$/))
})).check(S.isMinLength(1),S.isMaxLength(256))})
export type ProjectPayload=typeof projectPayload.Type

export const projectMessage=S.Union([
  S.Struct({kind:S.Literal('claim'),deployer:S.Boolean,policy:S.optional(sha256)}),
  S.Struct({kind:S.Literal('seal'),id:cloudId,bundle:projectPayload}),
  S.Struct({kind:S.Literal('lease'),id:cloudId}),
  S.Struct({kind:S.Literal('checkout'),id:cloudId}),
  S.Struct({kind:S.Literal('step'),id:cloudId,job:jobSchema}),
  S.Struct({kind:S.Literal('pass'),id:cloudId}),
  S.Struct({kind:S.Literal('promote'),id:cloudId,artifact:sha256}),
  S.Struct({kind:S.Literal('verify'),id:cloudId,version:versionId}),
  S.Struct({kind:S.Literal('receipt'),id:cloudId,receipt:projectReceipt}),
  S.Struct({kind:S.Literal('stop'),id:cloudId,reason:S.String.check(S.isMaxLength(500))})
])
export type ProjectMessage=typeof projectMessage.Type
export type ProjectReply={status:'idle'|'ok'|'superseded'|'recorded'|'rejected'|'claimed';ticket?:ProjectTicket;credential?:string;bundle?:ProjectPayload;restore?:ProjectPayload;recover?:string}
