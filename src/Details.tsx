import * as Effect from 'effect/Effect'
import {useSubmission} from './runtime'
import {useState} from 'react'
import type {FormEvent,ReactNode} from 'react'
import {ArrowLeft,ArrowUpRight,ChevronRight,CircleDot,GitPullRequest,RefreshCw,Rocket,Workflow} from 'lucide-react'
import type {Deployment,Issue,Job,NativeThread,Project,Pull,Run} from '../shared/model'
import * as S from 'effect/Schema'
import {branchRef,isSelf,production} from '../shared/pipeline'
import {deploymentUrl,issueUrl,prUrl,repoUrl,runUrl} from '../shared/github'
import {api} from './api'
import {ReleaseDecision,RetryProject} from './ProjectCI'
import {age,dateText,duration,sourceName,useInspector,useWorkspace} from './workspace'
import {Branch,CopyButton,Dialog,Status} from './ui'
import {RunProfile} from './Profile'
import {Comparison} from './Comparison'
import {timeline,elapsed} from '../shared/timing'
import {reference,resolveSelection,selectionHash,type Selection} from '../shared/overview'

export function External({href,children,className='button'}:{href:string;children:ReactNode;className?:string}){
  return <a className={className} href={href} target="_blank" rel="noopener noreferrer">{children}<ArrowUpRight size={17}/></a>
}
function OpenUpstream({href}:{href:string}){
  return <footer className="dialog-foot"><External href={href} className="button primary wide">Open on GitHub</External></footer>
}
function Fact({name,children}:{name:string;children:ReactNode}){
  return <div><dt>{name}</dt><dd>{children}</dd></div>
}
function ProjectFact({project}:{project:Project}){
  const {open}=useInspector()
  return <Fact name="Project"><button className="context-link" onClick={()=>open(project)}>{project.name}</button></Fact>
}
function Commit({sha,project}:{sha:string|null;project:Project}){
  if(!sha)return <>—</>
  return <span className="commit">{project.source==='github'?<a href={repoUrl(project)+'/commit/'+sha} target="_blank" rel="noopener noreferrer" className="context-link"><code>{sha.slice(0,8)}</code></a>:<code>{sha.slice(0,8)}</code>}<CopyButton label="Copy revision" value={sha}/></span>
}

function StepName({name}:{name:string}){
  const [full,expand]=useState(false)
  const pinned=/@([0-9a-f]{40})\b/i.exec(name)
  if(!pinned)return <span>{name}</span>
  const revision=full?pinned[1]:pinned[1].slice(0,8)
  return <span>{name.slice(0,pinned.index)}@<button className="action-id" aria-expanded={full}
    aria-label={revision+' · '+(full?'Shorten':'Show full')+' action revision for '+name.slice(0,pinned.index)}
    title={pinned[1]} onClick={()=>expand(v=>!v)}>{revision}</button>{name.slice(pinned.index+41)}</span>
}

function JobDetail({job,span}:{job:Job;span:number}){
  const [expanded,toggle]=useState(job.state==='failed')
  const timing=!job.reused&&job.state!=='skipped'&&job.state!=='running'?job.timing:undefined
  const canExpand=!!(job.detail||job.steps.length||timing)
  const position=timing?'Starts at '+elapsed(timing.startMs)+' · Ends at '+elapsed(timing.startMs+timing.elapsedMs):''
  return <div className={'job'+(span?' timed-job':'')}>
    <button aria-expanded={canExpand?expanded:undefined} className="job-row" disabled={!canExpand} onClick={()=>toggle(v=>!v)}>
      <Status state={job.state} size={21}/><b>{job.name}</b>
      {!!span&&timing&&<span className="time-track" title={position} aria-hidden="true">
        <span className={'time-interval '+job.state} style={{left:(100*timing.startMs/span)+'%',width:(100*timing.elapsedMs/span)+'%'}}/>
      </span>}
      <span className="num">{job.reused?'Reused':timing?elapsed(timing.elapsedMs):duration(job.duration)}</span>
      {canExpand&&<ChevronRight size={18}/>}
    </button>
    {canExpand&&expanded&&<div className="steps">
      {timing&&<div className="timing-info">
        <span>{position}</span>
        {timing.needs&&<span>{timing.needs.length?'Requires '+timing.needs.join(', '):'No prerequisites'}</span>}
        {timing.readyMs!==undefined&&<span>Ready at {elapsed(timing.readyMs)} · Waited {elapsed(timing.startMs-timing.readyMs)}</span>}
      </div>}
      {job.detail&&<p className={job.state==='failed'?'error':''}>{job.detail}</p>}
      {job.steps.map((step,i)=><div className={'step '+step.state} key={i}>
        <Status size={17} state={step.state}/><StepName name={step.name}/><span className="num">{duration(step.duration)}</span>
      </div>)}
    </div>}
  </div>
}
export function RunChecks({project,branch,retry,active}:{project:Project;branch:string;retry?:Run;active?:Selection}){
  const {show,inspect}=useWorkspace()
  const release=isSelf(project)&&branch===production
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const submit=useSubmission(setBusy,setError)
  // Keep the submission mounted if the live view beats the POST response.
  // The exact attempt returned by Studio opens with its own focused read.
  if(!busy&&active)return retry?null:<button className="button" onClick={()=>inspect(active)}>View run</button>
  function start(){
    if(busy)return
    submit(Effect.gen(function*(){
      const entry=yield* api<Run>('checks',{projectId:project.id,branch,retryOf:retry?.id})
      show({type:'run',entry})
    }))
  }
  const action=<div className="run-action">
    <button className="button primary" disabled={busy} onClick={()=>void start()}>{release&&!busy?<Rocket size={16}/>:<RefreshCw size={16} className={busy?'spin':''}/>}{release?(busy?'Queuing…':retry?'Retry pipeline':'Run pipeline'):busy?'Checking…':retry?'Retry checks':'Run checks'}</button>
    {error&&<span role="alert" className="error">{error}</span>}
  </div>
  return retry?<footer className="dialog-foot">{action}</footer>:action
}
function RunPanel({run,project}:{run:Run;project:Project}){
  const {data,show}=useInspector()
  const same=data.pulls.filter(p=>p.projectId===project.id&&p.head===run.sha)
  const previous=run.retryOf&&data.runs.find(r=>r.id===run.retryOf)
  const retry=data.runs.find(r=>r.retryOf===run.id)
  const trace=timeline(run.jobs??[])
  const span=trace.measured>=2?trace.span:0
  const failure=run.jobs?.find(j=>j.state==='failed')
  const failedStep=failure?.steps.find(s=>s.state==='failed')
  const snapshot=run.source==='local'&&run.title==='Working tree checks'
  const release=data.deployments.find(d=>d.runId===run.id)
  return <>
    <div className="dialog-scroll">
      <div className="detail-title"><Workflow size={25}/><h3>{run.name}</h3></div>
      <div className="byline"><Status state={run.state} labeled size={18}/><span>#{run.number} · Attempt {run.attempt}</span></div>
      {run.title&&run.title!==run.name&&<p className="long">{run.title}</p>}
      <ReleaseDecision key={run.review?.id??run.id} run={run}/>
      {run.runner==='cloudflare'&&run.state==='queued'&&run.review?.state!=='waiting'&&!run.intent&&<p className="body-note" role="status">Waiting for a Cloudflare runner. The queue is checked every minute.</p>}
      {(run.checksOnly||isSelf(project)&&run.runner==='cloudflare'&&run.branch!==production)&&
        <p className="body-note">Checks only · Merge status unverified · Deployment disabled</p>}
      {failure&&<p className="failure-note"><strong>Failed</strong> {failure.name}{failedStep?' · '+failedStep.name:''}</p>}
      <dl className="facts">
        <ProjectFact project={project}/><Fact name="Branch"><Branch name={run.branch}/></Fact>
        <Fact name={snapshot?'Snapshot':'Commit'}><Commit project={project} sha={run.sha}/></Fact>
        <Fact name="Duration">{duration(run.duration)}</Fact>
        <Fact name="Started">{dateText(run.startedAt)}</Fact><Fact name="Source">{sourceName[run.source]} · {run.event.replaceAll('_',' ')}</Fact>
        {run.executor==='effect'&&<><Fact name="Policy">Blood</Fact><Fact name="Execution">Effect</Fact></>}
        {run.runner==='cloudflare'&&<><Fact name="Runner">Cloudflare · Linux</Fact><Fact name="Target">{run.jobs?.some(j=>j.name==='Deploy with Alchemy')?'Production · Alchemy':'Checks only'}</Fact></>}
        {run.artifact&&<Fact name={run.executor==='effect'?'Bundle SHA-256':'Asset SHA-256'}><span className="commit"><code>{run.artifact.slice(0,12)}</code><CopyButton label="Copy asset digest" value={run.artifact}/></span></Fact>}
      </dl>
      {release&&<button className="related" onClick={()=>show({type:'deployment',entry:release})}><Rocket size={17}/> {release.environment} deployment</button>}
      {same.map(p=><button className="related" key={p.id} onClick={()=>show({type:'pull',entry:p})}><GitPullRequest size={17}/> #{p.number} · {p.title}</button>)}
      {previous&&<button className="related" onClick={()=>show({type:'run',entry:previous})}><ArrowLeft size={16}/> Previous attempt</button>}
      {retry&&<button className="related" onClick={()=>show({type:'run',entry:retry})}>Next attempt <ChevronRight size={16}/></button>}
      <RunProfile run={run}/>
      <div className="jobs-heading"><h3 className="subheading">Jobs</h3>
        {span>0&&<span>{trace.parallel?elapsed(trace.parallel)+' in parallel':'No overlap'}</span>}
      </div>
      {span>0&&<div className="time-summary">
        {trace.measured} jobs timed{trace.peak>1?' · Up to '+trace.peak+' at once':''} · {elapsed(span)} from {run.source==='github'?'first timed job':'start'}
      </div>}
      {run.jobs?.length?run.jobs.map((job,i)=><JobDetail key={i} job={job} span={span}/>):<p className="body-note">No job details in this snapshot. {run.source==='github'?'Open the run on GitHub to see all steps.':''}</p>}
      {run.source==='local'&&<p className="body-note">For a local retry with unchanged inputs, run <code>npm run ci -- retry {run.id} --publish{data.local?' --local':''}</code>.</p>}
    </div>
    {run.source==='github'&&<OpenUpstream href={runUrl(project,run)}/>}
    {run.source==='branchline'&&run.intent?.state!=='unknown'&&['failed','canceled'].includes(run.state)&&!retry&&<RetryProject run={run}/>}
    {run.source==='artifacts'&&['failed','canceled'].includes(run.state)&&(!run.runner||run.branch!==production||project.head===run.sha)&&
      <RunChecks project={project} branch={run.branch} retry={run} active={retry?reference({type:'run',entry:retry}):undefined}/>}
  </>
}

function LinkedRuns({project,sha,runId}:{project:Project;sha:string|null;runId?:string}){
  const {data,show}=useInspector()
  const runs=data.runs.filter(r=>r.projectId===project.id&&r.sha===sha&&(!runId||runId===r.id))
  if(!runs.length)return null
  return <section><h3 className="subheading">{runId?'Release verification':'CI for this commit'}</h3>
    {runs.map(r=><button className="job-row" key={r.id} onClick={()=>show({type:'run',entry:r})}>
      <Status state={r.state} size={20}/><b>{r.name} #{r.number}</b><time>{age(r.startedAt,true)}</time><ChevronRight size={17}/>
    </button>)}
  </section>
}
function ThreadForm({thread}:{thread:NativeThread}){
  const {refresh}=useInspector()
  const [comment,setComment]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const submit=useSubmission(setBusy,setError)
  function save(e?:FormEvent){
    e?.preventDefault()
    if(busy)return
    submit(Effect.gen(function*(){
      yield* api('threads/edit',{id:thread.id,...(e?{text:comment.trim()}:{open:!thread.open})})
      if(e)setComment('')
      yield* refresh()
    }))
  }
  return <div className="discussion">
    <h3 className="subheading">Discussion</h3>
    {thread.body&&<p className="long">{thread.body}</p>}
    {thread.comments.map((entry,i)=><div key={i} className="comment"><time>{dateText(entry.at)}</time><p className="long">{entry.text}</p></div>)}
    <form className="form" onSubmit={save}>
      <label htmlFor="reply">Add a comment</label>
      <textarea id="reply" maxLength={8000} rows={3} value={comment} onChange={e=>setComment(e.target.value)}/>
      {error&&<p role="alert" className="error">{error}</p>}
      <div className="inline-actions">
        <button type="button" className="button" disabled={busy} onClick={()=>void save()}>{thread.open?'Close':'Reopen'} {thread.kind==='pull'?'pull request':'issue'}</button>
        <button className="button primary" disabled={busy||!comment.trim()}>Comment</button>
      </div>
    </form>
  </div>
}
function IssuePanel({project,item}:{project:Project;item:Pull|Issue}){
  const {data}=useInspector()
  const thread=data.threads.find(t=>t.id===item.id)
  const pr='head' in item?item:null
  const decision=thread&&!thread.open?'Closed':pr?data.decisions[pr.id]:'Open'
  const checkLabel=decision?.startsWith('Checks ')||decision==='No check result'
  const Glyph=pr?GitPullRequest:CircleDot
  return <>
    <div className="dialog-scroll">
      <div className="detail-title"><Glyph size={25}/><h3>{item.title} <span>#{item.number}</span></h3></div>
      <div className="byline">{pr&&<Status state={pr.checks} labeled={checkLabel?decision:true} size={18}/>}
        {!checkLabel&&<span>{decision}</span>}
        <span>{item.author??'Unknown author'} · {age(item.createdAt,true)}</span>
      </div>
      {pr?.checks==='failed'&&project.source==='github'&&<div className="failure-note">
        {pr.failedChecks?.length?<ul aria-label="Failed checks">{pr.failedChecks.map(name=><li key={name}>{name}</li>)}</ul>:
          <span>GitHub reported a failure without a check name in this snapshot.</span>}
        <External href={prUrl(project,pr)+'/checks'} className="context-link">See checks on GitHub</External>
      </div>}
      <dl className="facts"><ProjectFact project={project}/>
        <Fact name="Updated">{dateText(item.updatedAt)}</Fact>
        {pr&&<><Fact name="From"><Branch name={pr.branch}/></Fact><Fact name="Into"><Branch name={pr.base}/></Fact>
          <Fact name="Head commit"><Commit project={project} sha={pr.head}/></Fact>
          {project.source==='github'&&<Fact name="Files changed">{pr.files} <span className="green">+{pr.additions}</span> <span className="error">−{pr.deletions}</span></Fact>}
          {(thread?.base||pr.baseSha)&&<Fact name="Base commit"><Commit project={project} sha={thread?.base??pr.baseSha!}/></Fact>}
          {pr.prior&&pr.prior.head!==pr.head&&<Fact name="Previous head"><Commit project={project} sha={pr.prior.head}/></Fact>}
          {pr.prior?.baseSha&&pr.prior.baseSha!==pr.baseSha&&<Fact name="Previous base"><Commit project={project} sha={pr.prior.baseSha}/></Fact>}</>}
        <Fact name="Comments">{item.comments}</Fact>
        {item.labels.length>0&&<Fact name="Labels">{item.labels.join(', ')}</Fact>}
      </dl>
      {pr&&<LinkedRuns project={project} sha={pr.head}/>}
      {pr&&thread?.open!==false&&<section className="landing-info" aria-label="Merge and deployment">
        <strong>{pr.conflicted?'Resolve conflicts before merging':project.source==='github'?'Merge on GitHub':'Preview locally'}</strong>
        {pr.prior&&<p>Refs changed. Check results belong to the exact head shown above.</p>}
        <p>{project.source==='github'?'GitHub decides whether this can merge. ':'A clean preview is advisory. '}Checks on this branch cannot authorize a production deployment.</p>
        {project.source==='artifacts'&&S.is(branchRef)(pr.branch)&&S.is(branchRef)(pr.base)&&
          <code>npm run --silent ci -- candidate --base {pr.base} {pr.branch}</code>}
      </section>}
      {pr&&thread&&<Comparison pr={pr}/>}
      {thread&&<ThreadForm thread={thread}/>}
    </div>
    {project.source==='github'&&<OpenUpstream href={pr?prUrl(project,pr):issueUrl(project,item)}/>}
  </>
}
function DeployPanel({project,entry}:{project:Project;entry:Deployment}){
  const {data,show}=useInspector()
  const previous=data.deployments.filter(d=>d.projectId===entry.projectId&&d.environment===entry.environment&&!!d.url===!!entry.url&&d.id!==entry.id&&d.createdAt<entry.createdAt).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,4)
  return <>
    <div className="dialog-scroll">
      <div className="detail-title"><Rocket size={25}/><h3>{entry.environment}</h3></div>
      <div className="byline"><Status state={entry.state} labeled size={19}/><span>{age(entry.createdAt,true)}</span></div>
      <dl className="facts">
        <ProjectFact project={project}/><Fact name="Branch"><Branch name={entry.branch}/></Fact>
        <Fact name={entry.snapshot?'Snapshot':'Commit'}><Commit project={project} sha={entry.sha}/></Fact><Fact name="Triggered by">{entry.actor??'Unknown'}</Fact>
        <Fact name="Created">{dateText(entry.createdAt)}</Fact><Fact name="Last update">{dateText(entry.updatedAt)}</Fact>
        {entry.deployer==='alchemy'&&<Fact name="Deployed with">Alchemy</Fact>}
        {entry.id.startsWith('worker-')&&<Fact name="Cloudflare version"><span className="commit"><code>{entry.id.slice(7,15)}</code><CopyButton label="Copy Worker version" value={entry.id.slice(7)}/></span></Fact>}
      </dl>
      <LinkedRuns project={project} sha={entry.sha} runId={entry.runId}/>
      {previous.length>0&&<section><h3 className="subheading">Previous deployments</h3>
        {previous.map(d=><button key={d.id} className="job-row" onClick={()=>show({type:'deployment',entry:d})}>
          <Status state={d.state} size={19}/><b>{d.sha?.slice(0,8)||d.environment}</b><time>{dateText(d.createdAt)}</time><ChevronRight size={16}/>
        </button>)}</section>}
    </div>
    {entry.url?<footer className="dialog-foot"><External href={entry.url}>Open Worker</External></footer>:
      project.source==='github'&&<OpenUpstream href={deploymentUrl(project,entry)}/>}
  </>
}

export function Details(){
  const {show,panel,data}=useInspector()
  if(!panel||!['run','pull','issue','deployment'].includes(panel.type)||!('entry' in panel)||!('projectId' in panel.entry))return null
  const project=data.project
  if(project.id!==panel.entry.projectId)return null
  if(panel.type!=='run'&&panel.type!=='deployment'&&panel.type!=='pull'&&panel.type!=='issue')return null
  const resolved=resolveSelection(data,reference(panel))
  if(!resolved)return null
  const id=selectionHash(reference(resolved))
  const link=location.origin+'/'+id
  const close=()=>show(null)
  if(resolved.type==='run')return <Dialog key={id} link={link} title="Run details" close={close}><RunPanel project={project} run={resolved.entry}/></Dialog>
  if(resolved.type==='deployment')return <Dialog key={id} link={link} title="Deployment details" close={close}><DeployPanel project={project} entry={resolved.entry}/></Dialog>
  return <Dialog key={id} link={link} title={resolved.type==='pull'?'Pull request':'Issue'} close={close}><IssuePanel project={project} item={resolved.entry}/></Dialog>
}
