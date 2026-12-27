import * as Effect from 'effect/Effect'
import * as Queue from 'effect/Queue'
import * as Exit from 'effect/Exit'
import * as Clock from 'effect/Clock'
import * as Cause from 'effect/Cause'
import type { Job, Pull, Outcome, PreviewReport } from './model.ts'

export const workflows = {
  verify: ['Blood policy', 'Type checks', 'Unit tests', 'Build dashboard', 'Worker preview', 'Quality gate'],
  project: ['Checkout','Install dependencies','Test','Build','Verify output','Quality gate'],
  repository: ['Snapshot', 'File policy', 'Manifests', 'Lockfiles', 'Documentation', 'Quality gate']
} as const
export type Workflow = keyof typeof workflows
export const reviews = ['Unknown', 'Draft', 'Conflicts', 'Changes requested', 'Checks failed',
  'Checks pending', 'Review required', 'No check result', 'Checks passed', 'Approved'] as const
const maskOf = (i:number) => 1 << i
const refreshCommands={begin:1,stage:2,publish:3,fail:4,takeover:5} as const
const actions=['reject','issue','coalesce','stage','receipt','publish','fail','incomplete','conflict'] as const
const reads=['defer','recent','full','remove'] as const
// Keep the numeric wire codes stable across Worker and Blood builds.
export const githubEvents=['installation','installation_repositories','repository','workflow_run','workflow_job',
  'check_run','check_suite','status','deployment','deployment_status','pull_request','pull_request_review',
  'issues','issue_comment'] as const
export type ReleaseFacts={trusted:boolean;current:boolean;active:boolean;seen?:boolean;manual?:boolean;verified?:boolean;checks?:boolean}
const releaseActions=['reject','build','promote','supersede','record','checked'] as const
const flowId={verify:0,repository:1,project:2} as const
const projectMessages={push:1,checkout:2,publish:3} as const
const releaseMessages={claim:1,promote:2,record:3,finish:4} as const
export type Lease={generation:number;phase:number}
export type RefreshEvent=keyof typeof refreshCommands
export type CoverageFacts={owned:boolean;known:boolean;fresh:boolean;changed:boolean;active:boolean;rotate:boolean;incomplete:boolean;force:boolean}

export const watchGoals=['change','checks','review','approval','merged'] as const
export type WatchGoal=typeof watchGoals[number]

export function createEngine(module: WebAssembly.Module) {
  const instance = new WebAssembly.Instance(module)
  const call = instance.exports.branchline as (op: number, kind:number,a:number,b:number,c:number) => number
  const transition=instance.exports.advance as (...args:number[])=>number
  const receive=instance.exports.receive as (...args:number[])=>number
  const reconcile=instance.exports.reconcile as (flags:number)=>number
  const delivery=instance.exports.github_event as (kind:number,facts:number)=>number
  const focus=instance.exports.github_focus as (kind:number,runs:number,heads:number)=>number
  const retry=instance.exports.github_retry as (failures:number,minimum:number)=>number
  const summarize=instance.exports.github_checks as (facts:number)=>number
  const candidate=instance.exports.candidate as (flags:number,count:number)=>number
  const lane=instance.exports.preview_lane as (a:number,b:number,c:number)=>number
  const capacity=instance.exports.capacity as (limit:number,used:number,seconds:number,read:number)=>number
  const manifest=instance.exports.manifest_reuse as (flags:number,matches:number,hits:number)=>number
  const approval=instance.exports.approval as (op:number,flags:number)=>number
  const watch=instance.exports.github_watch as (goal:number,facts:number)=>number
  const supersede=instance.exports.project_supersede as (flags:number)=>number
  const project=instance.exports.project_ci as (op:number,flags:number)=>number
  const release=instance.exports.release as (message:number,facts:number,passed:number)=>number
  const receiptDelay=instance.exports.receipt_delay as (attempt:number)=>number
  const rolloutDelay=instance.exports.rollout_delay as (attempt:number)=>number
  if(![call,transition,receive,reconcile,delivery,retry,summarize,watch,focus,candidate,lane,capacity,manifest,approval,project,supersede,release,receiptDelay,rolloutDelay].every(f=>typeof f==='function'))
    throw Error('Unsupported Blood engine. Rebuild with npm run blood.')
  function evaluate(op:number,flow:Workflow,a:number,b=0,c=0) {
    return call(op,flowId[flow],a,b,c)>>>0
  }
  return {
    candidate(count:number,f:{pinned:boolean;current:boolean;conflict:boolean;contained:boolean}){
      const facts=Number(f.pinned)|Number(f.current)<<1|Number(f.conflict)<<2|Number(f.contained)<<3
      return (['invalid','stale','conflict','contained','clean'] as const)[candidate(facts,count)]??'invalid'
    },
    previewLane(loads:readonly [number,number,number]){return lane(...loads)},
    capacity(limit:number,used:number,seconds:number,readOnly=false){
      if([limit,used,seconds].some(n=>!Number.isSafeInteger(n)||n<0||n>0xffffffff))return 'hold' as const
      return (['hold','reserve','read'] as const)[capacity(limit,used,seconds,Number(readOnly))]??'hold'
    },
    manifestReuse(eligible:boolean,prior:boolean,conflict:boolean,matches:number,hits:number){
      const result=manifest(Number(eligible)|Number(prior)<<1|Number(conflict)<<2,matches,hits)
      return result===2?'reuse':result===1?'shadow':'run'
    },
    approval(message:'seal'|'decide'|'reserve'|'restore',f:{eligible:boolean;current:boolean;fresh:boolean;sealed:boolean;
      approved?:boolean;waiting?:boolean;reserved?:boolean}){
      return approval({seal:1,decide:2,reserve:3,restore:4}[message],Number(f.eligible)|Number(f.current)<<1|
        Number(f.fresh)<<2|Number(f.sealed)<<3|Number(!!f.approved)<<4|Number(!!f.waiting)<<5|Number(!!f.reserved)<<6)===1
    },
    projectSupersedes(f:{trusted:boolean;changed:boolean;sameRef:boolean;incomingDefault:boolean;checksOnly:boolean;reserved:boolean}){
      return supersede(Number(f.trusted)|Number(f.changed)<<1|Number(f.sameRef)<<2|
        Number(f.incomingDefault)<<3|Number(f.checksOnly)<<4|Number(f.reserved)<<5)===1
    },
    projectCI(message:keyof typeof projectMessages,f:{owned:boolean;enabled:boolean;matches:boolean;
      pushes?:boolean;selected?:boolean;publish?:boolean;checks?:boolean}){
      return project(projectMessages[message],Number(f.owned)|Number(f.enabled)<<1|Number(!!f.pushes)<<2|
        Number(f.matches)<<3|Number(!!f.selected)<<4|Number(!!f.publish)<<5|Number(!!f.checks)<<6)===1
    },
    release(message:keyof typeof releaseMessages,f:ReleaseFacts,passed=0){
      const facts=Number(f.trusted)|Number(f.current)<<1|Number(f.active)<<2|Number(!!f.seen)<<3|
        Number(!!f.manual)<<4|Number(!!f.verified)<<5|Number(!!f.checks)<<6
      return releaseActions[release(releaseMessages[message],facts,passed)]??'reject'
    },
    receiptDelay:(attempt:number)=>receiptDelay(attempt)>>>0,
    rolloutDelay:(attempt:number)=>rolloutDelay(attempt)>>>0,
    githubEvent(event:string,owned:boolean,installed:boolean,known:boolean){
      const kind=githubEvents.findIndex(name=>name===event)+1
      return delivery(kind,Number(owned)|Number(installed)<<1|Number(known)<<2)
    },
    githubFocus(event:string,runs:number,heads:number){
      const scope=focus(githubEvents.findIndex(name=>name===event)+1,runs,heads)
      return {runs:!!(scope&1),heads:!!(scope&2)}
    },
    githubChecks(states:readonly Outcome[],incomplete=false){
      const order=['failed','running','queued','unknown','canceled','passed','skipped'] as const
      const bits=order.reduce((mask,state,i)=>mask|(Number(states.includes(state))<<i),Number(incomplete)<<3)
      return (['unknown','failed','running','queued','canceled','passed','skipped'] as const)[summarize(bits)]
    },
    githubWatch(goal:WatchGoal,f:{changed:boolean;settled:boolean;failed:boolean;review:boolean;approval:boolean;merged:boolean;closed:boolean}){
      const bits=Number(f.changed)|Number(f.settled)<<1|Number(f.failed)<<2|Number(f.review)<<3|
        Number(f.approval)<<4|Number(f.merged)<<5|Number(f.closed)<<6
      return watch(watchGoals.indexOf(goal),bits)
    },
    githubRetry(failures:number,minimum=0){return retry(failures,minimum)>>>0},
    refresh(lease:Lease,sender:number,event:RefreshEvent,facts:{expired?:boolean;conflict?:boolean;duplicate?:boolean;complete?:boolean}={}){
      const flags=Number(!!facts.expired)|Number(!!facts.conflict)<<1|Number(!!facts.duplicate)<<2|Number(!!facts.complete)<<3
      const reply=receive(lease.generation,lease.phase,sender,refreshCommands[event],flags)
      return {action:actions[reply&255],phase:reply>>>8}
    },
    coverage(f:CoverageFacts){
      const bits=Number(f.owned)|Number(f.known)<<1|Number(f.fresh)<<2|Number(f.changed)<<3|
        Number(f.active)<<4|Number(f.rotate)<<5|Number(f.incomplete)<<6|Number(f.force)<<7
      return reads[reconcile(bits)]
    },
    advance:(flow:Workflow,goals:number,state:number,code:0|1|2|3,index:number)=>
      transition(flowId[flow],goals,state,code,index)>>>0,
    dependencies: (flow:Workflow,step:number)=>evaluate(0,flow,step),
    plan: (flow:Workflow,targets=32)=>evaluate(1,flow,targets),
    ready: (flow:Workflow,goals:number,passed:number,unavailable:number)=>evaluate(2,flow,goals,passed,unavailable),
    invalidate: (flow:Workflow,changed:number)=>evaluate(3,flow,changed),
    reviewsFor(pulls:readonly Pull[]){
      const blocked=new Set<string>()
      const decisions=Object.fromEntries(pulls.map(pr=>{
        const flags=Number(pr.draft)|Number(pr.conflicted)<<1|Number(pr.review==='changes')<<2
          |Number(pr.checks==='failed')<<3|Number(['running','queued'].includes(pr.checks))<<4
          |Number(pr.review==='requested')<<5|Number(pr.checks==='passed')<<6|Number(pr.review==='approved')<<7
        const finding=evaluate(7,'verify',flags)
        const decision=reviews[finding&255]
        if(!decision)throw Error('Unknown Blood finding. Rebuild with npm run blood.')
        if(finding&256)blocked.add(pr.id)
        return [pr.id,decision]
      }))
      return {decisions,blocked}
    },
    rate(passed:number,failed:number) {
      const bp = evaluate(5,'verify',passed,failed)
      return bp>10000 ? null : bp/100
    },
    treePolicy:(step:number,facts:number) => evaluate(6,'repository',step,facts)
  }
}
export type Engine = ReturnType<typeof createEngine>

export function describe(engine:Engine,flow:Workflow,goals=32) {
  const graph=engine.plan(flow,goals)
  return workflows[flow].flatMap((name,index)=>graph&maskOf(index)?[{
    index,name, needs:workflows[flow].filter((_,i)=>engine.dependencies(flow,index)&maskOf(i))
  }]:[])
}

type Result = {ok:boolean;detail:string;preview?:PreviewReport}
// The low six bits of each field are step sets. Blood atomically reserves
// ready work in the third field before Effect dispatches the jobs.
const running=(word:number)=>(word>>>12)&63
export const executePlan=Effect.fn('ci.executePlan')(function*<E,R>(
  engine:Engine,flow:Workflow,run:(step:number)=>Effect.Effect<Result,E,R>,previous:Job[]=[],goals=32,
  completed?:(job:Job)=>Effect.Effect<void,E,R>
) {
  const plan=describe(engine,flow,goals)
  const jobs:Job[]=[]
  let passed=0
  let changed = 0
  for(const {name,index} of plan) {
    const prior=previous.find(j=>j.name===name)
    if(!prior || prior.state!=='passed') changed|=maskOf(index)
  }
  // A caller may pass prior jobs only for the very same snapshot and engine.
  const invalid=engine.invalidate(flow,changed)
  for(const {name,index} of plan) {
    const prior=previous.find(j=>j.name===name)
    if(prior && !(invalid&maskOf(index)) && index!==5) {
      jobs[index]={...prior,reused:true,duration:0,timing:undefined,preview:undefined}
      passed|=maskOf(index)
    }
  }
  // Each attempt owns its mailbox and child scope. The six jobs can send
  // at most one completion each, including when a child interrupts itself.
  const messages=yield* Queue.bounded<{index:number; job:Job|null}>(plan.length||1)
  const epoch=yield* Clock.currentTimeMillis
  let state=engine.advance(flow,goals,passed,0,0)
  let start=running(state)
  while(running(state)) {
    const readyMs=Math.max(0,(yield* Clock.currentTimeMillis)-epoch)
    for(const {name,index,needs} of plan) {
      if(!(start&maskOf(index)))continue
      const work=Effect.gen(function*(){
        const begin=yield* Clock.currentTimeMillis
        const result:Result=yield* Effect.suspend(()=>run(index)).pipe(Effect.catchCause(cause=>
          Cause.hasInterruptsOnly(cause)?Effect.interrupt:Effect.succeed({ok:false,detail:'The check could not complete.'})))
        const elapsedMs=Math.max(0,(yield* Clock.currentTimeMillis)-begin)
        const timing={readyMs,startMs:Math.max(readyMs,begin-epoch),elapsedMs,needs:[...needs]}
        const job:Job={name,state:result.ok?'passed':'failed',duration:Math.ceil(elapsedMs/1000),
          timing,detail:result.detail.slice(0,500),steps:[]}
        if(result.preview&&flow==='verify'&&index===4){
          // A container and a controller may disagree about wall time. Keep
          // suite-relative measurements even when they cannot be aligned.
          const {epoch:batch,suites,trial}=result.preview
          const offset=batch-begin
          const aligned=offset>=0&&offset<=900_000&&suites.every(s=>offset+s.startMs+s.elapsedMs<=elapsedMs)
          return {...job,preview:{offsetMs:aligned?offset:null,suites,...(trial?{trial}:{})}}
        }
        return job
      }).pipe(Effect.onExit(exit=>Queue.offer(messages,{index,job:Exit.isSuccess(exit)?exit.value:null})))
      yield* Effect.forkScoped(work)
    }
    const {index,job}=yield* Queue.take(messages)
    if(!job)return yield* Effect.interrupt // scope interrupts all siblings
    jobs[index]=job
    if(completed)yield* completed(job)
    const before=state
    state=engine.advance(flow,goals,before,job.state==='passed'?1:2,index)
    start=running(state)&~running(before)
  }
  return plan.map(({name,index}):Job=>jobs[index]??{
    name,state:'skipped',duration:null,steps:[],detail:'Blocked by a failed prerequisite.'
  })
},Effect.scoped)
