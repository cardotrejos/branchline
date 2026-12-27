import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import * as S from 'effect/Schema'
import {capture,required} from './runtime.ts'
import {destination} from './owner.ts'
import {describe,workflows,type Engine} from '../shared/engine.ts'
import {reproduce,verifyTargets,type Profile} from '../shared/profile.ts'
import {checkBranch,commands,gitSha,selfId} from '../shared/pipeline.ts'
import {cloudProfiles,flag} from './profile.ts'

const git=(...args:string[])=>capture('git',args).pipe(Effect.map(s=>s.trim()))
export const worktree=Effect.fn('agent.worktree')(function*(base='main'){
  const [ref,head,work,common,files,baseSha]=yield* Effect.all([
    git('branch','--show-current'),git('rev-parse','--verify','HEAD'),
    git('rev-parse','--absolute-git-dir'),git('rev-parse','--path-format=absolute','--git-common-dir'),
    git('status','--porcelain','--untracked-files=normal'),
    git('rev-parse','--verify','--end-of-options',base+'^{commit}').pipe(Effect.orElseSucceed(()=>null))
  ],{concurrency:4})
  const ancestor=baseSha?yield* git('merge-base',baseSha,head).pipe(Effect.orElseSucceed(()=>null)):null
  return {ref:ref||null,head,linked:work!==common,dirty:!!files,base,baseSha,ancestor,
    behind:ancestor?ancestor!==baseSha:null,platform:process.platform,architecture:process.arch,node:process.version}
})

export const targets=Effect.fn('agent.targets')(function*(input:string[]){
  const labels=input.filter(a=>!a.startsWith('--'))
  if(input.includes('--build-only'))labels.push('build')
  let mask=0
  for(const name of labels){
    const key=name==='test'?'unit':name==='verify'?'gate':name
    const index=verifyTargets.indexOf(key)
    yield* required(index>=0,'Unknown goal. Choose '+verifyTargets.join(', ')+'.')
    mask|=1<<index
  }
  return mask||32
})
export const planFor=(engine:Engine,goals:number)=>describe(engine,'verify',goals).map(s=>({
  id:verifyTargets[s.index],name:s.name,needs:s.needs.map(label=>verifyTargets[workflows.verify.findIndex(name=>label===name)]),
  command:commands[s.index].join(' ')||null}))
export function graphText(plan:ReturnType<typeof planFor>,format:'mermaid'|'dot'){
  const mermaid=format==='mermaid'
  const node=(id:string)=>'step_'+id
  const lines=plan.flatMap(step=>[
    mermaid?node(step.id)+'["'+step.name+'"]':node(step.id)+' [label="'+step.name+'"]',
    ...step.needs.map(need=>node(need)+(mermaid?' --> ':' -> ')+node(step.id))
  ])
  return [mermaid?'flowchart LR':'digraph CI {',...lines.map(l=>'  '+l),...(mermaid?[]:['}'])].join('\n')
}

export function triggerFor(engine:Engine,event:string,ref:string|null){
  const production=ref==='main',feature=!!ref&&S.is(checkBranch)(ref)
  const manual=event==='request'
  const selected=production&&event==='push'||feature&&manual
  const eligible=selected&&engine.release('claim',{current:true,trusted:true,active:false,manual,checks:feature})==='build'
  const result=event==='local'?'local':!eligible?'ignored':feature?'checks':'production'
  const reason=result==='local'?'Selected goals run in this checkout.':
    result==='checks'?'A signed owner request on a pinned feature head can start checks.':
    result==='production'?'A new private main head can start the full production gate.':
    event==='push'&&feature?'A feature push requires a signed checks request.':'This event has no matching private pipeline.'
  return {event,ref,result,reason,simulation:true,requiresFreshHead:eligible}
}
export const showPlan=Effect.fn('agent.plan')(function*(engine:Engine,args:string[],json:boolean){
  const format=flag(args,'format')
  const goals=yield* targets(args.slice(1))
  const plan=planFor(engine,goals)
  if(format==='mermaid'||format==='dot')return yield* Console.log(graphText(plan,format))
  const context=yield* worktree(flag(args,'base'))
  const event=flag(args,'event')??'local'
  yield* required(['local','request','push','pull_request','tag'].includes(event),'Use local, push, request, pull_request or tag.')
  const trigger=triggerFor(engine,event,flag(args,'ref')??context.ref)
  if(json)return yield* Console.log(JSON.stringify({version:1,worktree:context,trigger,goals,steps:plan,
    permissions:{changesRefs:false,deploys:false}}))
  yield* Console.log((context.ref??'Detached')+' · '+context.head.slice(0,12)+(context.dirty?' · uncommitted changes':'')+
    (context.linked?' · linked worktree':'')+(context.behind?' · base advanced':''))
  yield* Console.log('Trigger preview · '+trigger.result+' · '+trigger.reason)
  yield* Console.table(plan.map(s=>({id:s.id,job:s.name,needs:s.needs.join(', ')||'—',command:s.command??'aggregate'})))
})

export const follow=Effect.fn('agent.follow')(function*(args:string[],json:boolean){
  const sha=flag(args,'sha')??(yield* git('rev-parse','HEAD'))
  const branch=flag(args,'ref')??(yield* git('branch','--show-current'))
  const project=flag(args,'project')??flag(args,'repo')??selfId
  const exact=flag(args,'run')
  const seconds=flag(args,'timeout')??'900'
  yield* required(S.is(gitSha)(sha)&&branch&&branch.length<=255&&/^[a-zA-Z0-9-]{1,100}$/.test(project),
    'Supply --project=<project-id>, --ref=<branch> and --sha=<40-hex-commit>.')
  yield* required(/^\d{1,4}$/.test(seconds)&&Number(seconds)<=3600,'Use --timeout=0 to 3600 seconds.')
  const origin=yield* destination()
  const deadline=Date.now()+Number(seconds)*1000
  let current:Profile|undefined
  let last=''
  let pinned=exact
  for(;;){
    const rows=yield* cloudProfiles(origin,project,sha,branch)
    current=rows.find(r=>r.execution==='cloudflare'&&r.sha===sha&&(!pinned||pinned===r.id))
    if(current){
      pinned=current.id
      const state=current.state+' '+current.spans.filter(s=>s.state==='running').map(s=>s.name).join(', ')
      if(!json&&state!==last)yield* Console.log('#'+current.number+'.'+current.attempt,state.trim())
      last=state
      if(current.decision==='waiting'||!['queued','running'].includes(current.state))break
    }
    const remaining=deadline-Date.now()
    if(remaining<=0)break
    yield* Effect.sleep(Math.min(remaining,5000))
  }
  const outcome=current?.state??'unobserved'
  const gate=current?.spans.find(s=>s.id==='gate')
  const result={version:1,projectId:project,sha,ref:branch,id:current?.id??pinned??null,state:outcome,
    checks:gate?.state==='passed'?'passed':outcome,
    landing:current&&project===selfId&&branch==='main'?'observed on main':'unverified',failure:current?.firstFailure??null,
    reproduce:current?.reproduction?reproduce(current.reproduction):null,trial:current?.trial??null,
    approval:current?.decision??null,delivery:current?.delivery??null,
    deployment:current?(current.spans.find(s=>s.id==='verify')?.state??'disabled'):'unverified',
    link:current?origin+current.link:null,next:current?.next??'Check the selected branch and runner. A newer push can supersede a commit.'}
  if(json)yield* Console.log(JSON.stringify(result))
  else yield* Console.log(result.next,result.link??'')
  if(current?.decision==='waiting')process.exitCode=3
  else if(outcome!=='passed')process.exitCode=['failed','canceled'].includes(outcome)?1:2
})
