import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {useState} from 'react'
import {ArrowDownToLine,ChartNoAxesGantt,GitCompare} from 'lucide-react'
import {strict,type Run} from '../shared/model'
import {profiles,profileOf,reproduce,traceFor,compareProfiles,type Profile} from '../shared/profile'
import {elapsed} from '../shared/timing'
import {api} from './api'
import {useAction,useSubmission} from './runtime'
import {CopyButton,Select,Status} from './ui'
import './profile.css'

const format=(v:number|null)=>v===null?'—':elapsed(v)
const signed=(v:number|null)=>v===null?'—':(v<0?'−':v>0?'+':'')+elapsed(Math.abs(v))
const label=(row:Profile)=>'#'+row.number+'.'+row.attempt+' · '+row.sha.slice(0,8)+' · '+format(row.wallMs)
const download=(profile:Profile,trace:boolean)=>Effect.scoped(Effect.gen(function*(){
  const data=trace?traceFor(profile):profile
  if(!data)return
  const url=yield* Effect.acquireRelease(Effect.sync(()=>URL.createObjectURL(
    new Blob([JSON.stringify(data,null,2)],{type:'application/json'}))),url=>Effect.sync(()=>URL.revokeObjectURL(url)))
  const link=document.createElement('a')
  link.href=url
  link.download='branchline-'+profile.id+(trace?'.otlp':'')+'.json'
  link.click()
  yield* Effect.sleep(500)
}))

function Compare({profile,others}:{profile:Profile;others:readonly Profile[]}){
  const [selection,select]=useState('')
  if(!others.length)return <p className="profile-caption" role="status">No other finished attempt is available for this pipeline.</p>
  const prior=others.find(p=>p.id===selection)??others.find(p=>p.startedAt<profile.startedAt)??others[0]
  const diff=compareProfiles(prior,profile)
  return <div className="profile-comparison">
    <Select label="Compare against" value={prior.id} change={select} options={others.map(p=>[p.id,label(p)])}/>
    <p className="profile-caption" role="status">Elapsed change <b>{signed(diff.wallDeltaMs)}</b>
      {diff.warnings.length?' · '+diff.warnings.join(' · '):''}</p>
    <table><thead><tr><th>Stage</th><th>Prior</th><th>Current</th><th>Change</th></tr></thead>
      <tbody>{diff.steps.map(s=><tr key={s.id}><th scope="row">{s.name}</th>
        <td>{format(s.beforeMs)}</td><td>{format(s.afterMs)}</td>
        <td title={s.change}>{s.change==='measured'?signed(s.deltaMs):s.change==='unmeasured'?'—':s.change}</td></tr>)}</tbody></table>
  </div>
}

export function RunProfile({run}:{run:Run}){
  const [other,setOther]=useState<readonly Profile[]|null>(null)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const open=useSubmission(setBusy,setError)
  const action=useAction()
  if(run.source==='github')return null
  const profile=profileOf(run)
  const {wallMs,overlapMs,coveredMs,unassignedMs,queueMs,spans,criticalPath}=profile
  const longest=spans.find(s=>s.id===profile.longest)
  if(!longest)return null
  const suites=spans.filter(s=>s.parent==='preview'||s.parent==='preview.e2e')
  const last=Math.max(...suites.map(s=>(s.waitMs??0)+(s.elapsedMs??0)),1)
  const compare=()=>open(Effect.gen(function*(){
    const data=yield* api<unknown>('profiles',{projectId:run.projectId,limit:25})
    const rows=yield* S.decodeUnknownEffect(profiles,strict)(data).pipe(
      Effect.mapError(()=>Error('Refresh to read the latest profiles.')))
    setOther(rows.filter(p=>p.id!==run.id&&p.execution===profile.execution&&p.source===run.source&&p.wallMs!==null))
  }))
  return <section className="run-profile" aria-label="Run profile">
    <div className="profile-heading"><h3><ChartNoAxesGantt size={19}/> Run profile</h3>
      <button onClick={()=>other?setOther(null):compare()} disabled={busy} aria-expanded={!!other}>
        <GitCompare size={15}/>{busy?'Loading…':other?'Close comparison':'Compare'}</button></div>
    <div className="profile-metrics">
      <div>Elapsed<strong>{format(wallMs)}</strong></div>
      <div>Overlap<strong>{format(overlapMs)}</strong></div>
      <div>Unassigned<strong>{format(unassignedMs)}</strong></div>
      {profile.decisionMs!=null&&<div>Approval<strong>{format(profile.decisionMs)}</strong></div>}
      {queueMs!==null&&<div>Queued<strong>{format(queueMs)}</strong></div>}
    </div>
    <p className="profile-lead"><b>{longest.name}</b> took {format(longest.elapsedMs)}
      {!!wallMs&&longest.elapsedMs!<=wallMs?' ('+Math.round(100*longest.elapsedMs!/wallMs)+'% of elapsed time)':''}.
    </p>
    {profile.trial&&<div className="profile-comparison">
      <b>Preview experiment</b>
      <p className="profile-caption">Same builder · {profile.trial.tests} browser cases per pass. The baseline ran first.</p>
      <table><thead><tr><th>Schedule</th><th>Elapsed</th><th>Command time</th></tr></thead>
        <tbody>{(['baseline','balanced'] as const).map(mode=><tr key={mode}><th>{mode==='baseline'?'Baseline':'Balanced'}</th>
          <td>{format(profile.trial![mode].wallMs)}</td><td>{format(profile.trial![mode].processMs)}</td></tr>)}</tbody></table>
      <p className="profile-caption">Command time sums overlapping processes. The timeline below shows the balanced pass.</p>
    </div>}
    {profile.reproduction&&<div className="profile-repro">
      <b>{profile.reproduction.kind}</b> · Reproduce {profile.revisionKind==='snapshot'?'in this snapshot':'at '+profile.sha.slice(0,12)}
      <div><code>{reproduce(profile.reproduction)}</code><CopyButton label="Copy reproduction command" value={reproduce(profile.reproduction)}/></div>
      {!!profile.reproduction.stopped.length&&<p>Skipped · {profile.reproduction.stopped.map(k=>spans.find(s=>s.id===k)?.name??k).join(', ')}</p>}
    </div>}
    {profile.restore&&<p className="profile-caption">{profile.restore.result==='restored'?
      <>Restored {profile.restore.bytes.toLocaleString()} bytes from <a href={'/#run/'+run.projectId+'/'+profile.restore.producer+'/'+profile.restore.attempt}>
        attempt {profile.restore.attempt}</a> · verification took {format(profile.restore.validationMs)}. Tests ran again.</>:
      <>Rebuilt output · {profile.restore.result}.</>}</p>}
    {spans.filter(s=>s.prediction).map(s=><p key={s.id} className="profile-caption">{s.name} · {s.prediction}
      {s.validationMs!=null?' · verified in '+format(s.validationMs):''}</p>)}
    {suites.length>0&&<div className="suite-lanes">
      <p>Preview suites <span>Wait / execution</span></p>
      {suites.map(s=><div className={'suite-lane'+(s.parent==='preview.e2e'?' shard':'')} key={s.id}>
        <Status state={s.state} size={16}/><span>{s.name}</span>
        <div aria-hidden="true"><i style={{left:100*s.waitMs!/last+'%',width:100*s.elapsedMs!/last+'%'}} className={s.state}/></div>
        <span>{format(s.waitMs)} / {format(s.elapsedMs)}</span>
      </div>)}
    </div>}
    <details>
      <summary>Timing breakdown</summary>
      <p className="profile-caption">Timed jobs cover {format(coveredMs)}. Overlap counts once. Unassigned time is outside measured stages.</p>
      {criticalPath.length>0&&<p className="profile-caption">Measured dependency path<br/>
        {criticalPath.map(k=>spans.find(s=>s.id===k)?.name).join(' → ')}</p>}
      {spans.filter(s=>s.reason==='reused').map(s=><p key={s.id} className="profile-caption">
        {s.name} reused from <code>{s.producer??'unknown attempt'}</code></p>)}
      <div className="profile-tools">
        <button onClick={()=>action(download(profile,false))}><ArrowDownToLine size={16}/>Profile JSON</button>
        {wallMs!==null&&<button onClick={()=>action(download(profile,true))}><ArrowDownToLine size={16}/>OTLP trace</button>}
      </div>
    </details>
    {error&&<p className="error" role="alert">{error}</p>}
    {other&&<Compare profile={profile} others={other}/>}
  </section>
}
