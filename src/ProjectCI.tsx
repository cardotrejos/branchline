import {useEffect,useState} from 'react'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {ArrowRight,ArrowUpRight,Check,ChevronRight,CircleCheck,Cloud,GitBranch,Pause,Play,RefreshCw,
  Rocket,Settings2,ShieldCheck,Terminal,Workflow} from 'lucide-react'
import {type Project,type Run,strict} from '../shared/model'
import {changeResult,directory,inspection,leaseSeconds,managerCommand,minuteLimit,projectTarget,recipe,type Discovery,type Inspection,
  type ProjectRequest,type ProjectSummary,type Recipe} from '../shared/project-ci'
import {Dialog,Field,ProjectIcon,CopyButton} from './ui'
import {api} from './api'
import {registerGithubApp} from './github-login'
import {start,useSubmission} from './runtime'
import {elapsed} from '../shared/timing'
import {dateText,useCatalog,useWorkspace} from './workspace'
import './project-ci.css'

const inspectSource=Effect.fn('ci.inspect')(function*(projectId:string,dir:string){
  const raw=yield* api<unknown>('ci',{kind:'inspect',projectId,directory:dir} satisfies ProjectRequest)
  return yield* S.decodeUnknownEffect(inspection,strict)(raw).pipe(
    Effect.mapError(()=>Error('Could not read this repository. Check GitHub access.')))
})
const change=Effect.fn('ci.change')(function*(input:ProjectRequest){
  const raw=yield* api<unknown>('ci',input)
  return yield* S.decodeUnknownEffect(changeResult,strict)(raw).pipe(
    Effect.mapError(()=>Error('Check the latest run before trying again.')))
})

export function CIChooser(){
  const {data,navigate,params}=useWorkspace()
  const [open,setOpen]=useState(false)
  const [term,setTerm]=useState('')
  const projects=data.options.filter(p=>p.source==='github')
  const query=term.trim().toLowerCase().split('/').at(-1)??''
  const results=projects.filter(p=>p.name.toLowerCase().includes(query))
  const match=results.find(p=>p.name.toLowerCase()===query)??(results.length===1?results[0]:null)
  const select=(project:string)=>{
    setOpen(false)
    navigate('project',{project,tab:'runs',setup:'ci'})
  }
  if(!projects.length)return null
  return <>
    <button className="button primary choose-ci" onClick={()=>{
      if(params.project&&projects.some(p=>p.id===params.project))select(params.project)
      else {setTerm('');setOpen(true)}
    }}><Workflow size={18}/>Set up CI/CD</button>
    {open&&<Dialog kind="modal" className="ci-picker" title="Choose a GitHub project" close={()=>setOpen(false)}>
      <div className="dialog-scroll">
        <form onSubmit={event=>{event.preventDefault();if(match)select(match.id)}}>
          <Field placeholder="Find a repository" value={term} change={setTerm} focus/>
        </form>
        <div className="ci-repositories">{results.map(p=>
          <button type="button" key={p.id} onClick={()=>select(p.id)}><ProjectIcon project={p} size={18}/>
            <span className="ellipsis">{p.name}</span><ChevronRight size={17}/></button>)}</div>
        {!results.length&&<p role="status" className="muted">No repositories match this search.</p>}
      </div>
    </Dialog>}
  </>
}

function useProjectAction(){
  const {inspect,notify,refresh}=useWorkspace()
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const submit=useSubmission(setBusy,setError)
  function perform(input:ProjectRequest,done?:()=>void){
    if(busy)return
    submit(Effect.gen(function*(){
      const {runId,attempt}=yield* change(input)
      done?.()
      if(input.kind==='decide'||input.kind==='reconcile'){
        notify(input.kind==='reconcile'?'Rechecking the serving version.':input.decision==='approve'?'Approved. The runner will recheck the commit and target.':'Deployment rejected.')
        yield* refresh()
      }else if(runId){
        if(input.kind==='enable')notify(input.recipe.review?'CI enabled. Production will wait for your approval.':'CI enabled. Your first run is queued.')
        inspect({type:'run',id:runId,projectId:input.projectId,attempt})
      }
      else {notify('Pipeline paused. Existing deployments stay live.');yield* refresh()}
    }))
  }
  return {busy,error,perform}
}
export function RetryProject({run}:{run:Run}){
  const {busy,error,perform}=useProjectAction()
  const {navigate}=useWorkspace()
  const revision=run.fingerprint
  if(!revision)return null
  return <footer className="dialog-foot ci-retry">
    {error&&<p className="error" role="alert">{error}</p>}
    <button className="button" onClick={()=>navigate('project',{project:run.projectId,tab:'runs'})}>Project CI/CD</button>
    <button className="button primary" disabled={busy} onClick={()=>perform({kind:'run',
      projectId:run.projectId,revision,retryOf:run.id})}><RefreshCw size={16}/>Retry pipeline</button>
  </footer>
}

type Props={project:Project;ci:ProjectSummary}
export function ProjectCI({project:p,ci}:Props){
  const {params,data,navigate,inspect}=useCatalog()
  const [editing,setEditing]=useState(params.setup==='ci')
  const config=ci.configured
  const {busy,error,perform}=useProjectAction()
  const latest=data.pipeline?.latest
  const active=latest&&['queued','running'].includes(latest.state)?latest.ref:null
  const live=config?.target
  const capacity=ci.capacity
  function close(){
    setEditing(false)
    if(params.setup==='ci')navigate('project',{...params,setup:undefined},true)
  }
  const action=config?.enabled?'Edit pipeline':config?'Resume CI/CD':'Set up CI/CD'
  const caption=config?.enabled?
    (config.recipe.onPush?'On push to '+config.branch:'Manual runs')+(config.recipe.checkBranch?' · Check '+config.recipe.checkBranch:'')+' · '+
    (config.recipe.deploy==='off'?'Build and test':config.recipe.review?'Review before deployment':config.recipe.deploy==='worker'?'Deploy Worker':'Deploy static site'):
    config?'Paused · '+config.branch:p.archived?'Archived repositories can’t run new builds.':
    'Build and test on Cloudflare. Add deployments with Alchemy when you’re ready.'
  return <section className={'ci-controls'+(config?' configured':'')} aria-label="Branchline CI/CD">
    <div className="ci-overview">
      <Workflow className="green" size={23}/>
      <div><h3>Branchline CI/CD</h3>
        <p>{caption}{live&&<> · <a href={live} target="_blank" rel="noopener noreferrer">Open Worker <ArrowUpRight size={14}/></a></>}</p>
      </div>
    </div>
    <div className="ci-tools">
      {config?.enabled&&<button className="button" disabled={busy} onClick={()=>perform({kind:'pause',
        revision:config.revision,projectId:p.id})}><Pause size={15}/>Pause</button>}
      {!p.archived&&<button className={'button'+(config?.enabled?'':' primary')} disabled={busy||!!active}
        onClick={()=>setEditing(true)}>{config?.enabled&&<Settings2 size={16}/>}{action}{!config?.enabled&&<ArrowRight size={16}/>}</button>}
      {active?<button className="button primary" onClick={()=>inspect(active)}>View run</button>:
        config?.enabled&&<button className="button primary" disabled={busy||!ci.available||!ci.runner}
          onClick={()=>perform({kind:'run',revision:config.revision,projectId:p.id})}><Play size={15}/>{busy?'Working…':'Run now'}</button>}
    </div>
    {capacity&&config?.enabled&&<div className="ci-capacity">
      <div><strong>Today · UTC</strong> {elapsed(capacity.usedSeconds*1000)} used
        {capacity.limitSeconds!==null?' of '+capacity.limitSeconds/60+' min':''}
        {capacity.reservedSeconds>0?' · '+capacity.reservedSeconds/60+' min reserved':''}
        {' · '}{capacity.starts} {capacity.starts===1?'start':'starts'}</div>
      {capacity.projectWaiting>0&&<div>This project · {capacity.projectWaiting} waiting · oldest {elapsed(capacity.projectOldestMs)}</div>}
      <div>All GitHub projects · {capacity.active} running · {capacity.waiting} waiting
        {capacity.waiting>0?' · oldest '+elapsed(capacity.oldestMs):''}</div>
      {capacity.held&&<strong role="status">Daily limit reached. The next {leaseSeconds/60}-minute reservation can start after {dateText(capacity.resetAt)}.</strong>}
    </div>}
    {(error||config?.error)&&<p className="error" role="alert">{error||config?.error}</p>}
    {config?.enabled&&!ci.runner&&<p role="status">Waiting for the Cloudflare runner to check in.</p>}
    {editing&&<Setup project={p} ci={ci} close={close}/>}
  </section>
}

const empty:Recipe={directory:'',onPush:true,install:'',test:'',build:'',deploy:'off',output:''}
const cleanDir=(v:string)=>v.trim().replace(/^\.\//,'').replace(/\/+$/,'').replace(/^\.$/,'')
const choices=[['off','Checks only'],['static','Static site'],['worker','Worker']] as const
const host=(id:string)=>{
  const suffix=location.hostname.split('.').slice(1).join('.')
  return projectTarget(id)+(suffix.endsWith('.workers.dev')?'.'+suffix:' on workers.dev')
}
function Plan({value}:{value:Recipe}){
  const release=value.deploy!=='off'
  return <ol className="ci-plan" aria-label="Execution order">
    {['Checkout',...(value.install?['Install']:[]),'Test','Build',...(release?['Package']:[]),'Gate',...(release?[...(value.review?['Approve']:[]),'Deploy','Verify']:[])].map((label,i)=>
      <li key={label}>{i>0&&<ChevronRight size={13} aria-hidden/>}{label}</li>)}
  </ol>
}
function repoTitle(p:Project,sha?:string){
  return <div className="ci-repo"><span className="github-mark" aria-hidden/>
    <b>{p.owner}/{p.name}</b><span><GitBranch size={14}/>{p.branch}</span>
    {sha&&<code>{sha.slice(0,8)}</code>}</div>
}
function Access({project,ci,link,busy,checkAccess,preview,register}:Props&{
    link?:string;busy:boolean;checkAccess:()=>void;preview:()=>void;register:()=>void}){
  const {navigate}=useWorkspace()
  if(!ci.available)return <div className="ci-access">
    <h3>{project.archived?'This repository is archived':'Connect your GitHub workspace'}</h3>
    <p>{project.archived?'Unarchive this project on GitHub and sync before setting up a pipeline.':
      'Start with a synced repository you own. Open GitHub settings to check your workspace connection.'}</p>
    {!project.archived&&<button className="button" onClick={()=>navigate('settings')}>Workspace settings</button>}
    <button className="ci-link" onClick={preview}>Preview configuration <ArrowRight size={16}/></button>
  </div>
  return <div className="ci-access">
    <h3>{link?'Select this repository on GitHub':'Connect GitHub for builds'}</h3>
    <p>{link?'In the CI App, choose “Only select repositories” and add '+project.name+'. Return here to check access.':
      'Set up a separate private GitHub App once. Choose “Only select repositories” and select the projects you want to build.'}</p>
    <ul>
      <li><ShieldCheck size={19}/><div><b>Read-only checkout</b><p>Branchline reads code and receives push events. Your sync App and GitHub Actions stay as they are.</p></div></li>
      <li><Terminal size={19}/><div><b>Review your commands</b><p>Check the detected scripts and default branch before the first run.</p></div></li>
      <li><Cloud size={19}/><div><b>Optional Cloudflare deployment</b><p>Publishing stays off until you approve a public target for this project.</p></div></li>
    </ul>
    <div className="ci-connect">
      {link?<a className="button primary" target="_blank" rel="noopener noreferrer" href={link}>Select repositories <ArrowUpRight size={16}/></a>:
        <button className="button primary" disabled={busy} onClick={register}>Continue to GitHub <ArrowRight size={16}/></button>}
      {link&&<button className="button" disabled={busy} onClick={checkAccess}><RefreshCw size={16}/>Check access</button>}
      <button className="ci-link" onClick={preview}>Preview configuration</button>
    </div>
  </div>
}

function Setup({project:p,ci,close}:Props&{close:()=>void}){
  const [saved]=useState(ci.configured)
  const [value,setValue]=useState<Recipe>(saved?.recipe??empty)
  const [source,setSource]=useState<Inspection>()
  const [preview,setPreview]=useState(false)
  const [consent,setConsent]=useState(false)
  const [working,setWorking]=useState(ci.available&&ci.connected)
  const [problem,setProblem]=useState('')
  const submit=useSubmission(setWorking,setProblem)
  const {busy,error,perform}=useProjectAction()
  const selected=source?.selected
  const suggestion=selected?.suggestion
  const deploying=value.deploy!=='off'
  const blocked=busy||working
  const dir=cleanDir(value.directory)
  const input={...value,directory:dir,output:cleanDir(value.output)}
  const invalidDir=!S.is(directory)(dir)||value.directory.trim().startsWith('/')
  const changed=suggestion&&dir!==suggestion.directory
  const valid=!invalidDir&&!changed&&input.checkBranch!==p.branch&&S.is(recipe)(input)&&!value.output.trim().startsWith('/')
  const errorText=problem||error
  const draft=(patch:Partial<Recipe>)=>{setConsent(false);setValue(prev=>({...prev,...patch}))}
  function fill(s:Discovery){
    draft({install:s.install,test:s.test,build:s.build,directory:s.directory})
  }
  function load(path:string,detect:boolean){
    return inspectSource(p.id,path).pipe(Effect.tap(data=>Effect.sync(()=>{
      setConsent(false)
      setSource(data)
      if(data.selected&&detect)fill(data.selected.suggestion)
    })))
  }
  useEffect(()=>{
    if(!ci.available||!ci.connected)return
    setWorking(true)
    return start(load(saved?.recipe.directory??'',!saved).pipe(Effect.match({
      onSuccess:()=>setWorking(false),onFailure:e=>{setProblem(e.message);setWorking(false)}
    })))
  },[ci.available,ci.connected,p.id])
  const retry=()=>submit(load('',!saved))
  const connect=()=>submit(registerGithubApp('ci',p.id))
  const canEnable=!!selected&&valid&&ci.runner&&(!deploying||ci.deployer&&consent)&&!blocked
  const ready=preview||!!selected
  function enable(){
    if(!canEnable||!selected||preview)return
    perform({kind:'enable',projectId:p.id,revision:saved?.revision??null,recipe:input,
      installation:selected.installation,sha:selected.sha,branch:p.branch,publish:deploying?projectTarget(p.id):null},close)
  }
  const selectDeploy=(deploy:Recipe['deploy'])=>draft({deploy,reuse:deploy==='off'?undefined:value.reuse,review:deploy==='off'?undefined:value.review,output:deploy==='off'?'':saved?.recipe.deploy===deploy?
    saved.recipe.output:deploy==='worker'?'dist/worker.js':'dist'})
  return <Dialog title={preview?'Preview configuration':saved?'Pipeline settings':'Set up Branchline CI/CD'}
    kind={ready?'drawer':'modal'} className="ci-setup" close={close}>
    <div className="dialog-scroll">
      {repoTitle(p,selected?.sha)}
      {!ready?working?<div role="status" className="loading"><RefreshCw className="spin" size={17}/> Checking GitHub access…</div>:
        ci.connected&&ci.available&&!source?.installUrl?<div className="ci-access">
          <h3>Check repository access</h3>
          <button className="button" onClick={retry}>Try again</button>
          <button className="ci-link" onClick={()=>setPreview(true)}>Preview configuration</button>
        </div>:<Access project={p} ci={ci} link={source?.installUrl??undefined} busy={blocked}
          checkAccess={retry} preview={()=>setPreview(true)} register={connect}/>:
        <>
          {preview&&<p className="ci-note">Explore the options here. Connect GitHub to detect scripts and save settings. This preview won’t start a run.</p>}
          <fieldset className="ci-fields" disabled={blocked}>
            <legend>Build and test</legend>
            <p className="ci-hint">Run shell commands in order on Linux. Keep secrets out of these fields.</p>
            <div className="ci-field">
              <label htmlFor="ci-directory">Working directory</label>
              <div className="ci-dir"><input id="ci-directory" value={value.directory} placeholder="Repository root" spellCheck={false}
                onChange={e=>draft({directory:e.target.value})} maxLength={180}/>
                {!preview&&<button className="button" disabled={invalidDir} onClick={()=>submit(load(dir,true))}>Detect</button>}</div>
              {invalidDir&&<small role="alert">Use a relative directory such as apps/web.</small>}
              {changed&&!invalidDir&&<small role="status">Select Detect to check this directory and refresh commands.</small>}
            </div>
            {suggestion&&!changed&&<div className="ci-detected" role="status">
              <CircleCheck size={16}/>{suggestion.manager==='custom'?'Directory verified. Enter your commands.':
                suggestion.manager==='html'?'Found index.html. Include other public files in the build command.':
                'Detected '+suggestion.manager+(suggestion.scripts.length?' · '+suggestion.scripts.length+' scripts':'')}
            </div>}
            {(['install','test','build'] as const).map((key,i)=>
              <div className="ci-field" key={key}>
                <label htmlFor={'ci-'+key}>{['Install','Test','Build'][i]}{!i&&<em>optional</em>}</label>
                <input id={'ci-'+key} spellCheck={false} autoComplete="off" required={!!i} maxLength={400}
                  value={value[key]} onChange={e=>draft({[key]:e.target.value})}
                  placeholder={['npm ci','npm test','npm run build'][i]} list={i?'ci-scripts':undefined}/>
              </div>)}
            <datalist id="ci-scripts">{suggestion?.scripts.map(s=>
              <option key={s} value={managerCommand(suggestion.manager)+' run '+s}/>)}</datalist>
            <div className="ci-field">
              <label htmlFor="ci-minutes">Daily runner minutes <em>optional</em></label>
              <input type="number" id="ci-minutes" placeholder="No daily limit" min={leaseSeconds/60} max={1440} step={1}
                aria-describedby="ci-minutes-note" value={value.dailyMinutes??''}
                onChange={e=>draft({dailyMinutes:e.target.value===''?undefined:e.target.valueAsNumber})}/>
              <small id="ci-minutes-note">{value.dailyMinutes!==undefined&&!S.is(minuteLimit)(value.dailyMinutes)?
                'Enter 16–1,440 whole minutes or leave blank.':
                'Each start reserves 16 minutes. Unused time returns when it finishes. A reviewed deployment needs a second start. Resets at midnight UTC.'}</small>
            </div>
            <label className="ci-check"><input type="checkbox" checked={value.onPush} onChange={e=>draft({onPush:e.target.checked,checkBranch:undefined})}/>
              <span>Run on push to <code>{p.branch}</code>. Closely spaced pushes use the latest commit.</span></label>
            {value.onPush&&<div className="ci-field">
              <label htmlFor="ci-branch">Extra branch for checks <em>optional</em></label>
              <input id="ci-branch" spellCheck={false} autoComplete="off" maxLength={180} placeholder="feature/checkout"
                value={value.checkBranch??''} onChange={e=>draft({checkBranch:e.target.value||undefined})}/>
              <small>{value.checkBranch===p.branch?'Choose a different branch.':
                'Use one exact branch in this repository. Future pushes run tests and builds with deployment disabled.'}</small>
            </div>}
          </fieldset>
          <fieldset className="ci-fields" disabled={blocked}>
            <legend>Deployment</legend>
            <div className="ci-modes">{choices.map(([key,label])=>
              <button type="button" key={key} aria-pressed={value.deploy===key} onClick={()=>selectDeploy(key)}>
                {value.deploy===key&&<Check size={15}/>}{label}</button>)}</div>
            {deploying?<>
              <div className="ci-field">
                <label htmlFor="ci-output">{value.deploy==='static'?'Output directory':'Worker module'}</label>
                <input id="ci-output" value={value.output} spellCheck={false} maxLength={180}
                  onChange={e=>draft({output:e.target.value})} placeholder={value.deploy==='static'?'dist':'dist/worker.js'}/>
                <small>{value.deploy==='static'?'A directory with index.html, up to 256 files and 5 MiB. Exclude source maps and symlinks.':
                  'One bundled ES module (.js or .mjs) up to 5 MiB, without project secrets or resource bindings.'}</small>
              </div>
              <div className="ci-target">
                <b><Rocket size={16}/>Cloudflare Worker · Alchemy</b>
                <code>{saved?.target?.slice(8)??host(p.id)}</code>
              </div>
              <label className="ci-check"><input type="checkbox" checked={!!value.review} onChange={e=>draft({review:e.target.checked,reuse:undefined})}/>
                <span>Require my approval for each deployment. Verified output stays private for up to 24 hours.</span></label>
              {value.review&&<label className="ci-check"><input type="checkbox" checked={!!value.reuse}
                onChange={e=>draft({reuse:e.target.checked})}/>
                <span>Keep verified output for a retry of this commit. Use for reproducible builds. Tests and approval repeat.</span></label>}
              <label className="ci-check"><input type="checkbox" checked={consent} onChange={e=>setConsent(e.target.checked)}/>
                <span>Publish this output publicly after {value.review?'I approve the exact build':value.onPush?'each successful run on '+p.branch:'each successful manual run'}.</span></label>
            </>:<p className="ci-hint">Builds and tests run in an isolated container. Nothing is published.</p>}
          </fieldset>
          <div className="ci-final">
            <h3>Run plan</h3><Plan value={value}/>
            {value.checkBranch&&<p className="ci-hint">Checks only on <code>{value.checkBranch}</code>. Deployment stays limited to <code>{p.branch}</code>.</p>}
            <p className="ci-hint">The first run starts when you enable CI/CD. GitHub Actions stay unchanged.</p>
          </div>
        </>}
    </div>
    {(errorText||ready)&&<footer className="dialog-foot">
      {errorText&&<p role="alert" className="error">{errorText}</p>}
      {error&&selected&&<button className="ci-link" disabled={blocked} onClick={()=>submit(load(dir,false))}>Check access again</button>}
      {!preview&&selected&&(!ci.runner||deploying&&!ci.deployer)&&<p role="status">{!ci.runner?
        'Waiting for the Cloudflare runner to check in.':'The project deployer is offline. Choose checks only to continue.'}</p>}
      {selected&&!preview&&<>
        {!valid&&!changed&&!invalidDir&&<span className="ci-hint">{!value.test.trim()||!value.build.trim()?
          'Enter test and build commands.':'Check your output path and commands.'}</span>}
        <button className="button" disabled={blocked} onClick={close}>Cancel</button>
        <button className="button primary" disabled={!canEnable} onClick={enable}>
          <Play size={15}/>{busy?'Queuing…':deploying?(value.review?'Enable and build':'Enable and deploy'):saved?'Save and run':'Enable and run'}</button>
      </>}
      {preview&&<button className="button primary" onClick={()=>setPreview(false)}>Back to connection</button>}
    </footer>}
  </Dialog>
}

export function ReleaseDecision({run}:{run:Run}){
  const {busy,perform,error}=useProjectAction()
  const [confirm,setConfirm]=useState(false)
  const r=run.review,intent=run.intent
  const revision=run.fingerprint
  const unknown=intent?.state==='unknown'
  if(run.source!=='branchline'||!revision||!r&&!unknown&&intent?.state!=='reconciling')return null
  const waiting=r?.state==='waiting'&&run.state==='queued'
  const decide=(decision:'approve'|'reject')=>{
    if(!r||busy)return
    perform({kind:'decide',projectId:run.projectId,id:run.id,revision,artifact:r.artifact,review:r.id,decision},()=>setConfirm(false))
  }
  const title=unknown?'Verify delivery':intent?.state==='reconciling'?'Checking the live version':
    waiting?'Ready for your review':r?.state==='consumed'?'Deployment approved':r?.state==='approved'?'Approved · Queued for deployment':
      r?.state==='rejected'?'Deployment rejected':r?.state==='superseded'?'Review canceled':'Approval expired'
  return <section className="release-decision" aria-label="Deployment decision">
    <h3><ShieldCheck size={19}/>{title}</h3>
    {r&&<>
      <p>{r.mode==='worker'?'Worker module':'Static site'} · {r.files} {r.files===1?'file':'files'} · {r.bytes.toLocaleString()} {r.bytes===1?'byte':'bytes'}</p>
      <dl>
        <dt>Destination</dt><dd><code>{r.target}</code> · Production</dd>
        <dt>Commit</dt><dd><code>{run.sha.slice(0,12)}</code></dd>
        <dt>Replaces</dt><dd>{r.previous?<code title={r.previous}>{r.previous.slice(0,12)}</code>:'First deployment'}</dd>
        <dt>Bundle</dt><dd><code>{r.artifact.slice(0,12)}</code><CopyButton label="Copy reviewed digest" value={r.artifact}/>
          {r.priorArtifact&&(r.priorArtifact===r.artifact?'Unchanged':'Changed')}</dd>
        {waiting?<><dt>Expires</dt><dd>{dateText(r.expiresAt)}</dd></>:r.actor&&r.decidedAt?
          <><dt>Decision by</dt><dd>{r.actor} · {dateText(r.decidedAt)}</dd></>:null}
      </dl>
    </>}
    {waiting&&<>
      <p>{confirm?'This publishes the reviewed bundle publicly to '+r!.target+'.':'All checks passed. The build container has stopped. A changed commit or target cancels this request.'}</p>
      <div className="release-buttons">
        <button className="button" disabled={busy} onClick={()=>confirm?setConfirm(false):decide('reject')}>{confirm?'Back':'Reject'}</button>
        <button className="button primary" disabled={busy} onClick={()=>confirm?decide('approve'):setConfirm(true)}>
          {confirm?'Approve and deploy':'Review deployment'}</button>
      </div></>}
    {unknown&&<><p>Cloudflare may already be serving this release. Check the live state before starting another deployment.</p>
      <button className="button" disabled={busy} onClick={()=>perform({kind:'reconcile',id:run.id,projectId:run.projectId})}>
        Recheck Cloudflare</button></>}
    {error&&<p className="error" role="alert">{error}</p>}
  </section>
}
