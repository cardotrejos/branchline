import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {githubAccess,githubConnection,type GithubAccess,type GithubConnection} from '../shared/connection'
import {strict} from '../shared/model'
import {browser,start,readPreference,useAction,useSubmission,savePreference} from './runtime'
import {useState,useEffect} from 'react'
import {startRegistration} from '@simplewebauthn/browser'
import {ArrowUpRight,Fingerprint,GitBranch,Laptop,LogOut,Moon,RefreshCw,Sun} from 'lucide-react'
import {distribution,elapsed,readTypes,type ReadTimes} from '../shared/timing'
import {api} from './api'
import {registerGithubApp,startGithubLogin} from './github-login'
import {dateText,progressLabel,useCatalog} from './workspace'

const choices=[['light','Light',Sun],['dark','Dark',Moon],['system','System',Laptop]] as const
const media=window.matchMedia('(prefers-color-scheme: dark)')
const preference=()=>readPreference()
function applyTheme(){
  const value=preference()
  document.documentElement.dataset.theme=value==='system'?media.matches?'dark':'light':value
}
applyTheme()
media.addEventListener('change',applyTheme)
window.addEventListener('storage',applyTheme)

const size=(bytes:number)=>bytes<1024?bytes+' B':bytes<1048576?(bytes/1024).toFixed(1)+' KiB':(bytes/1048576).toFixed(2)+' MiB'
const names={overview:'Overview',list:'Pages',detail:'Details'}
function reuse(received:number,total:number){
  const percent=100*(1-received/total)
  if(received&&percent>99.95)return '>99.9%'
  return percent.toFixed(1)+'%'
}
function Performance({samples}:{samples:ReadTimes}){
  const {data:{transfer},live}=useCatalog()
  return <details className="performance">
    <summary>Connection and performance</summary>
    <dl>
      <div><dt>Dashboard updates</dt><dd>{live?'Live':'Reconnecting'}</dd></div>
      {transfer&&<>
        <div><dt>Last sync payload</dt><dd>{size(transfer.received)} of {size(transfer.total)}</dd></div>
        <div><dt>Snapshot reused</dt><dd>{reuse(transfer.received,transfer.total)}</dd></div>
      </>}
    </dl>
    <h3>Response times in this tab</h3>
    <dl>{readTypes.map(kind=>{
      const stats=distribution(samples[kind])
      return stats&&<div key={kind}><dt>{names[kind]} <span>({stats.count})</span></dt>
        <dd>{elapsed(stats.median)} median{stats.p95!==null&&' · '+elapsed(stats.p95)+' p95'}</dd></div>
    })}</dl>
    <p>Times include the request and decoding. Only the last 50 fresh reads per view stay in this tab. The 95th percentile appears after 20 reads.</p>
    {transfer&&<p>Sync sizes count snapshot content and exclude request headers, signatures and the list of changed parts.</p>}
  </details>
}

const eventName=(event:string|null)=>event?event.replaceAll('_',' ').replace(/^./,c=>c.toUpperCase()):'Event'
const states={unavailable:'Local preview',setup:'Setup required',registered:'Waiting for installation',
  connected:'Connected',removed:'Installation removed',suspended:'Access suspended'}

function ProjectSync({samples}:{samples:ReadTimes}){
  const {data,sync,syncing,progress,refresh}=useCatalog()
  const [connection,setConnection]=useState<GithubConnection>()
  const [owner,setOwner]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const submit=useSubmission(setBusy,setError)
  useEffect(()=>start(Effect.gen(function*(){
    const current=yield* api<unknown>('github?version=2')
    setConnection(yield* S.decodeUnknownEffect(githubConnection,strict)(current))
  }).pipe(Effect.catch(()=>Effect.sync(()=>setError('Could not read the GitHub connection. Reload this page to retry.'))))),[data])
  const register=()=>submit(registerGithubApp('sync',connection?.owner?undefined:owner.trim()))
  const checkInstall=()=>submit(Effect.gen(function*(){
    yield* api('sync',{full:true})
    yield* refresh()
  }))
  const phase=connection?.phase
  const now=data.sync.connected
  return <section className="project-sync">
    <div className="setting-line">
      <h2>Project sync</h2>
      <span className={now?'green':'muted'}>{now?'Connected':phase?states[phase]:'Checking connection…'}</span>
    </div>
    <p>{data.githubProjects} owned GitHub projects · {data.lastImport?'Last sync '+dateText(data.lastImport):'No import yet'}</p>
    <p>Branchline reads pull requests, issues, checks, workflow results and deployments through a private GitHub App. Cloudflare handles updates automatically. The sync App has no source code or write permissions.{!data.personal&&' Project builds use a separate App that you set up in CI/CD.'}</p>
    {phase==='setup'&&<>
      {!connection?.owner&&<label>GitHub owner <input className="field" value={owner} maxLength={39} onChange={e=>setOwner(e.target.value)} /></label>}
      <div className="sync-actions"><button className="button primary" disabled={busy||(!connection?.owner&&!owner.trim())} onClick={register}>
        <GitBranch size={16}/>Connect GitHub <ArrowUpRight size={16}/></button>
        {connection?.owner&&<span className="muted">Private to @{connection.owner}</span>}</div>
      <p>GitHub will ask you to create the App and choose which repositories to include.</p>
    </>}
    {phase==='unavailable'&&!now&&<p>Connect GitHub from your deployed workspace. This preview uses saved data.</p>}
    {connection?.slug&&!now&&<div className="sync-actions">
      <a className="button primary" href={'https://github.com/apps/'+connection.slug+'/installations/new'}>
        {phase==='suspended'?'Review access':'Install GitHub App'} <ArrowUpRight size={16}/></a>
      <button className="button" disabled={busy||syncing} onClick={checkInstall}>{syncing?'Checking…':'Check installation'}</button>
    </div>}
    {now&&<div className="sync-actions">
      <button className="button" disabled={syncing} onClick={()=>sync()}><RefreshCw size={16} className={syncing?'spin':''}/>{syncing?'Syncing…':'Sync now'}</button>
      <button className="button" disabled={syncing} onClick={()=>sync(true)}>Full sync</button>
      {connection?.installed&&<a className="button" href={'https://github.com/settings/installations/'+connection.installed} target="_blank" rel="noreferrer">
        Manage access <ArrowUpRight size={16}/></a>}
    </div>}
    {progress&&<div className="sync-progress">
      <span role="status">{progressLabel(progress)}</span>
      <progress aria-label="Current sync stage" max={progress.total} value={progress.step==='publish'?undefined:progress.done}/>
    </div>}
    {connection?.slug&&<div className="performance">
      <dl>
        <div><dt>Repository access</dt><dd>{connection.selection==='all'?'All owned repositories':connection.selection==='selected'?'Selected repositories':'Pending'}</dd></div>
        <div><dt>Last verified webhook</dt><dd>{connection.lastDelivery?eventName(connection.lastEvent)+' · '+dateText(connection.lastDelivery):'Waiting for GitHub'}</dd></div>
        {connection.lastApplied&&<div><dt>Last webhook refresh</dt><dd title={dateText(connection.lastApplied.at)}>
          {eventName(connection.lastApplied.event)} · {elapsed(connection.lastApplied.ms)} after receipt</dd></div>}
        <div><dt>Webhook deliveries</dt><dd>{connection.delivered} accepted · {connection.duplicates} {connection.duplicates===1?'duplicate':'duplicates'}</dd></div>
        <div><dt>Sync queue</dt><dd>{connection.pending} pending · {connection.parked} failed</dd></div>
        {connection.recovery?.checked&&<div><dt>Last recovery check</dt><dd>{dateText(connection.recovery.checked)}</dd></div>}
        {!!connection.recovery?.rechecks&&<div><dt>Missed deliveries queued</dt><dd>{connection.recovery.rechecks}</dd></div>}
        {connection.lastSweep&&<div><dt>Last reconciliation</dt><dd>{dateText(connection.lastSweep)}</dd></div>}
        {connection.nextSweep&&<div><dt>Next reconciliation</dt><dd>{dateText(connection.nextSweep)}</dd></div>}
      </dl>
      {now&&<p>Webhook timing runs from receipt to publication. Every five minutes Branchline checks for missed deliveries and pushes without CI or PR activity. It reconciles all projects every six hours.</p>}
    </div>}
    {error&&<p role="alert" className="error">{error}</p>}
    {connection?.recovery?.error&&<p role="status" className="error">Recovery check failed. {connection.recovery.error}. {connection.recovery.next&&'Next check '+dateText(connection.recovery.next)+'.'}</p>}
    {connection?.error?<p role="status" className="error">{connection.error}. {connection.retryAt?'Retrying '+dateText(connection.retryAt)+'.':'Check GitHub access and retry the full sync.'}</p>:
      data.sync.error&&<p className="error">The last sync did not finish. Check GitHub access and try again.</p>}
    {data.notices.length>0&&<details><summary>{data.notices.length} sync notices</summary><ul>{data.notices.map((n,i)=><li key={i}>{n}</li>)}</ul></details>}
    <Performance samples={samples}/>
  </section>
}

function GithubSignIn(){
  const {data}=useCatalog()
  const [info,setInfo]=useState<GithubAccess>()
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const submit=useSubmission(setBusy,setError)
  useEffect(()=>start(Effect.gen(function*(){
    const value=yield* api<unknown>('github/sign-in')
    setInfo(yield* S.decodeUnknownEffect(githubAccess,strict)(value))
  }).pipe(Effect.catch(()=>Effect.sync(()=>setError('Could not load GitHub sign-in settings.'))))),[data])
  useEffect(()=>{
    if(info&&location.hash==='#workspace-access')document.getElementById('workspace-access')?.scrollIntoView({block:'start'})
  },[!!info])
  if(!info?.available&&!error)return null
  return <div className="github-access">
    <h3><span className="github-mark" aria-hidden="true"/>GitHub sign-in</h3>
    {info?.slug?<><p>Only @{data.owner} can sign in. {info.lastUsed?'Last sign-in '+dateText(info.lastUsed)+'.':'Sign in once to verify your account.'}</p>
      <div className="sync-actions">
        <button className="button" disabled={busy} onClick={()=>submit(startGithubLogin('/settings#workspace-access'))}>
          Verify GitHub sign-in <ArrowUpRight size={16}/></button>
        <a className="button" href={'https://github.com/settings/apps/'+info.slug} target="_blank" rel="noreferrer">Manage App <ArrowUpRight size={16}/></a>
      </div></>:info?.available&&<>
      <p>Create a private sign-in App for @{data.owner}. It verifies your GitHub identity without installing on repositories or changing project sync.</p>
      <button className="button" disabled={busy} onClick={()=>submit(registerGithubApp('login'))}>Enable GitHub sign-in <ArrowUpRight size={16}/></button>
    </>}
    {error&&<p role="alert" className="error">{error}</p>}
  </div>
}

export function Settings({samples}:{samples:ReadTimes}){
  const {data,logout,notify,refresh}=useCatalog()
  const [theme,setTheme]=useState(preference)
  const [registering,setRegistering]=useState(false)
  const dispatch=useAction()
  const submit=useSubmission(setRegistering,error=>{if(error)notify(error,'error')})
  const register=()=>submit(Effect.gen(function*(){
    const optionsJSON=yield* api<Parameters<typeof startRegistration>[0]['optionsJSON']>('auth/register',{})
    const response=yield* browser(()=>startRegistration({optionsJSON}))
    yield* api('auth/confirm',{response,challenge:optionsJSON.challenge})
    yield* refresh()
    notify('Passkey registered for this workspace.')
  }).pipe(Effect.mapError(e=>e.name==='NotAllowedError'?Error('Passkey setup canceled.'):e)))
  return <div className="settings">
    {data.personal&&<section>
      <h2>{data.lastImport?'Your private dashboard':'Welcome to Branchline'}</h2>
      <p>Only your personal GitHub repositories can appear here. Select the repositories to include when GitHub asks you to install the App.</p>
      {!data.local&&!data.passkeys&&<p><a href="#workspace-access"><strong>Add a passkey</strong></a> before signing out so you can return from this device.</p>}
    </section>}
    {data.personal&&<ProjectSync samples={samples}/>}
    <section><h2>Appearance</h2>
      <div className="theme-options">{choices.map(([key,label,Icon])=><button className="button" aria-pressed={theme===key} key={key}
        onClick={()=>dispatch(savePreference(key).pipe(Effect.match({
          onSuccess:()=>{setTheme(key);applyTheme()},
          onFailure:()=>notify('Could not save the theme in this browser.','error')
        })))}><Icon size={17}/>{label}</button>)}</div>
    </section>
    {!data.personal&&<ProjectSync samples={samples}/>}
    <section><h2>What appears in the queue</h2>
      <p>Open PRs with conflicts, failed checks or a required review appear once. Drafts stay in Pull requests. Human changes come before automated dependency updates.</p>
      <p>For the last 30 UTC days, the queue checks the latest result of each GitHub default branch workflow, each Branchline branch and each deployment environment. Archived projects stay out of the queue. Each CI date opens the recorded runs for that UTC day.</p>
      <p>Pass rate counts only passed and failed runs. Other includes canceled, skipped, pending and unknown outcomes. Each GitHub project contributes up to 50 open PRs, 50 open issues and 20 deployment records. Recent and failed runs get job summaries when available.</p>
    </section>
    <section id="workspace-access"><h2>Workspace access</h2>
      <p>{data.owner} · {data.local?'Local development':'Private Cloudflare workspace'}</p>
      <p>{data.gitEnabled?'Cloudflare Git is enabled for new repositories.':'This workspace tracks existing projects. Cloudflare Git is not connected.'}</p>
      {data.local?<p>Sign-in is disabled only on the development server bound to this device.</p>:<>
        <GithubSignIn/>
        <p>{data.passkeys} registered {data.passkeys===1?'passkey':'passkeys'}. Keep a passkey as a backup if you lose access to GitHub.</p>
        <div className="setting-line">
          <button className="button" disabled={registering} onClick={()=>void register()}><Fingerprint size={18}/>{registering?'Registering…':'Add a passkey'}</button>
          <button className="button" onClick={()=>void logout()}><LogOut size={16}/>Sign out</button>
        </div>
      </>}
    </section>
  </div>
}
