import * as S from 'effect/Schema'
import {outcome,reviewState,releaseIntent,previewTrial,restoreEvidence,manifestCheck,runSchema,type Job,type Run} from './model.ts'
import {workflows} from './engine.ts'
import {intervals,distribution} from './timing.ts'

const {id,sha,attempt,number,projectId,startedAt,source}=runSchema.fields
const ms=S.NullOr(number)
const code=S.String.check(S.isPattern(/^[a-z][a-z0-9.-]{0,63}$/))
const spanSchema=S.Struct({
  id:code,parent:S.NullOr(code),name:S.String,state:outcome,reason:S.Literals([
    'reused','executed','retry','blocked','unknown','waiting','active','canceled']),
  prediction:S.optional(manifestCheck),validationMs:S.optional(number),producer:S.NullOr(id),needs:S.NullOr(S.Array(code)),
  readyMs:ms,startMs:ms,elapsedMs:ms,waitMs:ms
})
const failureFile=S.String.check(S.isPattern(/^tests\/(browser|github|project-ci|pipeline|sign-in)\.spec\.ts:[1-9]\d{0,5}$/))
const reproduction=S.Struct({
  file:S.NullOr(failureFile),kind:S.Literals(['Assertion failed','Timed out','Check failed']),
  target:S.Literals(['test:e2e','test:integration','test:github','preview:check','check','test','build','blood']),
  stopped:S.Array(code).check(S.isMaxLength(10))
})
export const profileSchema=S.Struct({
  reproduction:S.optional(reproduction),trial:S.optional(previewTrial),
  version:S.Literal(1),id,projectId,sha,number,attempt,source,startedAt,state:outcome,
  decision:S.optional(reviewState),decisionMs:S.optional(ms),
  restore:S.optional(restoreEvidence),delivery:S.optional(releaseIntent.fields.state),runtime:S.optional(runSchema.fields.runtime.schema),parent:S.NullOr(id),
  execution:S.Literals(['cloudflare','local','repository']),revisionKind:S.Literals(['snapshot','commit']),
  link:S.String,artifact:S.NullOr(runSchema.fields.artifact.schema),queueMs:ms,wallMs:ms,coveredMs:ms,
  overlapMs:ms,unassignedMs:ms,peak:ms,longest:S.NullOr(code),criticalPath:S.Array(code),
  firstFailure:S.NullOr(code),next:S.String,spans:S.Array(spanSchema).check(S.isMaxLength(203))
})
export type Profile=typeof profileSchema.Type
export type Span=typeof spanSchema.Type
export const profileQuery=S.Struct({projectId,limit:S.optional(number.check(S.isBetween({minimum:1,maximum:200}))),
  runId:S.optional(id),sha:S.optional(sha),branch:S.optional(S.NonEmptyString.check(S.isMaxLength(255)))})
export const profiles=S.Array(profileSchema).check(S.isMaxLength(200))

// Labels for signed summaries come only from known pipeline stages. Repository
// commands, job logs, workflow text, branch names and environment stay private.
const names=new Map<string,string>([
  ['Checkout','checkout'],['Install dependencies','install'],['Deploy with Alchemy','deploy'],
  ['Verify production','verify'],['Blood policy','blood'],['Type checks','types'],
  ['Unit tests','unit'],['Build dashboard','build'],['Worker preview','preview'],['Quality gate','gate'],
  ['Test','test'],['Build','build'],['Verify output','output'],['Snapshot','snapshot'],
  ['File policy','files'],['Manifests','manifests'],['Lockfiles','locks'],['Documentation','docs']
])
export const verifyTargets=workflows.verify.map(name=>names.get(name)!)
const suiteTitles={'test:integration':'Worker integration','test:e2e':'Browser tests','test:github':'GitHub integration'}
const measured=(job:Job)=>!job.reused&&['passed','failed','canceled'].includes(job.state)?job.timing:undefined
function reason(job:Job,retry:boolean):Span['reason']{
  if(job.reused)return 'reused'
  if(job.state==='running')return 'active'
  if(job.state==='queued')return 'waiting'
  if(job.state==='canceled')return 'canceled'
  if(job.state==='skipped'&&job.detail==='Blocked by a failed prerequisite.')return 'blocked'
  if(!measured(job))return 'unknown'
  return retry?'retry':'executed'
}

// Follow the latest completed prerequisite at every join. Never infer a
// missing edge from the display order or from jobs with similar timestamps.
function critical(spans:Span[]){
  const timed=spans.filter(s=>!s.parent&&s.startMs!==null&&s.elapsedMs!==null)
  const end=(s:Span)=>s.startMs!+s.elapsedMs!
  const chain:string[]=[]
  let stage:Span|undefined=timed.sort((a,b)=>end(b)-end(a)).find(s=>s.needs?.length)
  while(stage){
    if(chain.includes(stage.id))return []
    chain.unshift(stage.id)
    const deps:readonly string[]|null=stage.needs
    if(!deps?.length)break
    const inputs:Span[]=timed.filter(s=>deps.includes(s.id))
    if(inputs.length!==deps.length)break
    stage=inputs[0]
  }
  return chain.length>1?chain:[]
}
// Extract only known self-CI targets and source locations. Never make
// commands, titles, assertion text or links from untrusted logs executable.
function diagnose(run:Run,failed:Span|undefined,spans:Span[]):typeof reproduction.Type|undefined{
  if(!failed||run.projectId!=='local-branchline')return
  const first=failed.id.startsWith('preview.e2e.')?'preview.e2e':failed.id
  const targets=new Map<string,typeof reproduction.Type.target>([['blood','blood'],['types','check'],['unit','test'],
    ['build','build'],['preview','preview:check'],['preview.e2e','test:e2e'],['preview.integration','test:integration'],
    ['preview.github','test:github']])
  const target=targets.get(first)
  if(!target)return
  const detail=run.jobs?.find(j=>j.state==='failed'&&names.get(j.name)===first.split('.')[0])?.detail??''
  const source=detail.match(/(?:^|\s)(tests\/[a-z-]+\.spec\.ts:\d+):\d+(?=\s|$)/)?.[1]
  const file=target==='test:e2e'&&S.is(failureFile)(source)?source:null
  const stopped=spans.filter(s=>!s.parent&&s.state==='skipped').map(s=>s.id).slice(0,10)
  const kind=/timed out|TimeoutError/i.test(detail)?'Timed out':/expect\(|AssertionError/.test(detail)?'Assertion failed':'Check failed'
  return {target,file,kind,stopped}
}
export function reproduce(info:NonNullable<Profile['reproduction']>){
  const target=info.target==='test'?'npm test':'npm run '+info.target
  const prefix=info.target.startsWith('test:')||info.target==='preview:check'?'npm run build && ':''
  return prefix+target+(info.file?' -- '+info.file:'')
}
export function profileOf(run:Run):Profile{
  const jobs=run.jobs??[]
  const spans:Span[]=[]
  const known=new Set<string>()
  for(const [i,j] of jobs.entries()){
    const canonical=names.get(j.name)
    const key=canonical&&!known.has(canonical)?canonical:'stage-'+(i+1)
    known.add(key)
    const timing=measured(j)
    const ready=timing?.readyMs
    const supplied=timing?.needs
    const needs=supplied?.every(k=>names.has(k))?supplied.map(k=>names.get(k)!):null
    spans.push({id:key,parent:null,name:canonical?j.name:'Stage '+(i+1),state:j.state,
      ...(j.prediction?{prediction:j.prediction,validationMs:j.validationMs}:{}),
      reason:reason(j,!!run.retryOf),producer:j.reused?j.producer??null:timing?run.id:null,needs,
      startMs:timing?.startMs??null,elapsedMs:timing?.elapsedMs??null,readyMs:ready??null,
      waitMs:timing&&ready!==undefined&&ready<=timing.startMs?timing.startMs-ready:null})
    if(key!=='preview'||!timing||!j.preview)continue
    const {suites,offsetMs}=j.preview
    const origin=offsetMs!==null&&suites.every(s=>offsetMs+s.startMs+s.elapsedMs<=timing.elapsedMs)?
      timing.startMs+offsetMs:null
    for(const s of suites){
      spans.push({id:'preview.'+s.name.slice(5),parent:key,name:suiteTitles[s.name],state:s.state,
        producer:run.id,needs:[],reason:run.retryOf?'retry':'executed',
        startMs:origin===null?null:origin+s.startMs,readyMs:origin===null?null:origin+s.readyMs,
        waitMs:s.startMs-s.readyMs,elapsedMs:s.elapsedMs})
      for(const [index,part] of (s.shards??[]).entries()){
        spans.push({id:'preview.e2e.'+(index+1),parent:'preview.e2e',name:part.projects.join(' + ')+' · '+part.tests+' tests',
          state:part.state,producer:run.id,needs:[],reason:run.retryOf?'retry':'executed',
          startMs:origin===null?null:origin+part.startMs,readyMs:origin===null?null:origin+part.readyMs,
          waitMs:part.startMs-part.readyMs,elapsedMs:part.elapsedMs})
      }
    }
  }
  const stats=intervals(jobs)
  const wall=Date.parse(run.updatedAt)-Date.parse(run.startedAt)
  const wallMs=run.duration!==null&&(wall>0||wall===0&&run.duration===0)&&['passed','failed','canceled'].includes(run.state)?wall:null
  const queue=run.queuedAt?Date.parse(run.startedAt)-Date.parse(run.queuedAt):null
  const longest=spans.filter(s=>!s.parent&&s.elapsedMs!==null).sort((a,b)=>b.elapsedMs!-a.elapsedMs!)[0]
  const failed=spans.find(s=>s.state==='failed'&&s.parent==='preview.e2e')||spans.find(s=>s.state==='failed'&&s.parent)||spans.find(s=>s.state==='failed')
  const evidence=diagnose(run,failed,spans)
  const trial=jobs.find(j=>j.name==='Worker preview')?.preview?.trial
  const next=run.review?.state==='waiting'?'Owner approval required. Open this attempt in Studio.':
    run.intent?.state==='unknown'?'Check the serving version in Studio.':
    failed?'Inspect '+failed.name+'.':run.state==='running'||run.state==='queued'?'Follow this attempt.':
    run.state==='passed'?'Review the completed checks.':'Check the attempt status.'
  return {version:1,id:run.id,projectId:run.projectId,number:run.number,attempt:run.attempt,
    sha:run.sha,source:run.source,state:run.state,startedAt:run.startedAt,
    ...(evidence?{reproduction:evidence}:{}),...(trial?{trial}:{}),
    ...(run.review?{decision:run.review.state,decisionMs:run.review.decidedAt?
      Math.max(0,Date.parse(run.review.decidedAt)-Date.parse(run.review.createdAt)):null}:{}),
    ...(run.restore?{restore:run.restore}:{}),...(run.intent?{delivery:run.intent.state}:{}),...(run.runtime?{runtime:run.runtime}:{}),
    revisionKind:run.source==='local'&&run.title==='Working tree checks'?'snapshot':'commit',
    execution:run.runner??(run.source==='local'?'local':'repository'),parent:run.retryOf??null,
    link:'/#run/'+run.projectId+'/'+run.id+'/'+run.attempt,artifact:run.artifact??null,
    wallMs,queueMs:queue!==null&&queue>=0?queue:null,coveredMs:stats.measured?stats.covered:null,
    overlapMs:stats.measured?stats.parallel:null,peak:stats.measured?stats.peak:null,
    unassignedMs:wallMs!==null&&stats.measured&&stats.span<=wallMs?wallMs-stats.covered:null,
    longest:longest?.id??null,criticalPath:critical(spans),firstFailure:failed?.id??null,next,spans}
}

export const difference=(a:number|null,b:number|null)=>a!==null&&b!==null?b-a:null
export function compareProfiles(before:Profile,after:Profile){
  const warnings:string[]=[]
  if(before.projectId!==after.projectId)warnings.push('Different projects')
  if(before.execution!==after.execution||before.source!==after.source)warnings.push('Different execution environments')
  if(before.runtime!==after.runtime)warnings.push('Different or unrecorded toolchains')
  if(before.trial||after.trial)warnings.push('Includes paired preview runs')
  if(before.decision||after.decision)warnings.push('Includes time waiting for review')
  if(before.sha!==after.sha)warnings.push('Different revisions')
  if(before.state!==after.state)warnings.push('Different results')
  if(before.spans.some(s=>s.reason==='reused')||after.spans.some(s=>s.reason==='reused'))warnings.push('Includes reused work')
  const ids=new Set([...after.spans,...before.spans].map(s=>s.id))
  const steps=[...ids].map(id=>{
    const a=before.spans.find(s=>s.id===id),b=after.spans.find(s=>s.id===id)
    const changedGroup=!!(a&&b&&id.startsWith('preview.e2e.')&&a.name!==b.name)
    const from=a?.elapsedMs??null,to=b?.elapsedMs??null
    return {id,name:(b??a)!.name,beforeMs:from,afterMs:to,deltaMs:changedGroup?null:difference(from,to),
      change:changedGroup?'different group':!a?'added':!b?'removed':a.reason==='reused'||b.reason==='reused'?'reused':
        from===null||to===null?'unmeasured':a.state!==b.state?'result changed':'measured'}
  })
  if(steps.some(s=>s.change==='different group'))warnings.push('Different shard assignments')
  if(steps.some(s=>s.change==='added'||s.change==='removed'))warnings.push('Different steps')
  return {version:1,before:before.id,after:after.id,warnings,wallDeltaMs:difference(before.wallMs,after.wallMs),steps}
}

export function budgetFor(rows:readonly Profile[],key:string,limitMs:number){
  const samples=rows.map(row=>key==='total'?row.wallMs:row.spans.find(s=>s.id===key)?.elapsedMs??null)
  const stats=distribution(samples.filter(v=>v!==null))
  const compatible=rows.every(r=>r.execution===rows[0].execution&&r.projectId===rows[0].projectId&&r.runtime===rows[0].runtime&&!r.decision&&!r.trial&&r.state==='passed'&&
    !r.spans.some(s=>s.reason==='reused'))
  const medianMs=compatible&&stats&&stats.count>=3&&stats.count===rows.length?stats.median:null
  return {key,limitMs,count:stats?.count??0,medianMs,result:medianMs===null?'unknown':medianMs>limitMs?'over':'within'}
}

// Export only on explicit request. Use absolute timestamps, never fake an
// epoch for a child when the two clocks cannot be aligned.
export function traceFor(profile:Profile){
  if(profile.wallMs===null)return null
  const traceId=crypto.randomUUID().replaceAll('-','')
  const spanId=()=>crypto.randomUUID().replaceAll('-','').slice(0,16)
  const root=spanId(),base=Date.parse(profile.startedAt)
  const ids=new Map(profile.spans.map(s=>[s.id,spanId()]))
  const nanos=(ms:number)=>String(BigInt(base+ms)*1000000n)
  const attributes=(fields:Record<string,string>)=>Object.entries(fields).map(([key,stringValue])=>({key,value:{stringValue}}))
  const status=(state:Span['state'])=>({code:state==='failed'?2:state==='passed'?1:0})
  const spans=[{traceId,spanId:root,name:'Branchline CI',kind:1,startTimeUnixNano:nanos(0),
    endTimeUnixNano:nanos(profile.wallMs),status:status(profile.state),
    attributes:attributes({'cicd.pipeline.run.id':profile.id,'vcs.ref.head.revision':profile.sha})},
    ...profile.spans.flatMap(s=>s.startMs===null||s.elapsedMs===null?[]:[{
      traceId,spanId:ids.get(s.id)!,parentSpanId:s.parent?(ids.get(s.parent)??root):root,name:s.name,kind:1,
      startTimeUnixNano:nanos(s.startMs),endTimeUnixNano:nanos(s.startMs+s.elapsedMs),status:status(s.state),
      attributes:attributes({'branchline.step':s.id,'branchline.reason':s.reason,
        ...(s.waitMs===null?{}:{'branchline.wait_ms':String(s.waitMs)})})
    }])]
  return {resourceSpans:[{resource:{attributes:attributes({'service.name':'branchline'})},
    scopeSpans:[{scope:{name:'branchline.ci',version:'1'},spans}]}]}
}
