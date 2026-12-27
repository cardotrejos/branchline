import * as Effect from 'effect/Effect'
import {after,copy,start,useAction,useSubmission} from './runtime'
import {useEffect,useRef,useState} from 'react'
import type {FormEvent,KeyboardEvent} from 'react'
import {ArrowDown,ArrowUp,ChevronRight,CircleDot,Copy,CornerDownLeft,GitPullRequest,LogOut,Pin,RefreshCw,Rocket,Settings,Workflow} from 'lucide-react'
import type {SearchResults} from '../shared/catalog'
import type {Directory,Project} from '../shared/model'
import {api,message,search} from './api'
import {match,useWorkspace} from './workspace'
import {Blank,CopyButton,Dialog,Field,ProjectIcon,Status} from './ui'

function Search(){
  const {show,inspect,navigate,data}=useWorkspace()
  const [q,setQ]=useState('')
  const [cursor,setCursor]=useState(0)
  const [found,setFound]=useState<{query:string;rows:SearchResults;error?:string}>()
  const list=useRef<HTMLDivElement>(null)
  const pending=useRef<string|null>(null)
  const results=found?.query===q?found.rows:[]
  const loading=found?.query!==q
  const current=Math.min(cursor,results.length-1)
  useEffect(()=>{list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({block:'nearest'})},[current])
  function select(item:SearchResults[number]){
    if(item.ref)inspect(item.ref)
    else navigate('project',{project:item.projectId})
  }
  useEffect(()=>{
    return start(search(q).pipe(Effect.delay(q?80:0),Effect.match({
      onSuccess:rows=>{
        setFound({query:q,rows})
        // Enter can beat the network. Never select a previous query's row.
        if(pending.current===q&&rows.length)select(rows[0])
        pending.current=null
      },
      onFailure:error=>{pending.current=null;setFound({query:q,rows:[],error:message(error)})}
    })))
  },[q,data])
  function keyboard(e:KeyboardEvent<HTMLDivElement>){
    if(e.key==='Enter'){
      e.preventDefault()
      if(loading)pending.current=q
      else if(results.length)select(results[current])
    }
    if(!results.length)return
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      e.preventDefault()
      setCursor((current+(e.key==='ArrowDown'?1:-1)+results.length)%results.length)
    }
  }
  return <Dialog title="Search workspace" kind="modal" className="picker" close={()=>show(null)}>
    <div className="dialog-scroll" onKeyDown={keyboard}>
      <Field placeholder="Search projects, PRs, runs, issues or commits" value={q} change={v=>{pending.current=null;setQ(v.slice(0,512));setCursor(0)}} focus controls="search-results" active={current>=0?'match-'+current:undefined}/>
      <div ref={list} id="search-results" role="listbox" aria-label="Results" className="picker-list">
        {results.map((item,i)=>{
          const type=item.ref?.type
          const Icon=type==='pull'?GitPullRequest:type==='run'?Workflow:type==='deployment'?Rocket:CircleDot
          return <button key={item.ref?.id??item.projectId} id={'match-'+i} className="option" role="option" aria-selected={i===current} tabIndex={-1}
            onClick={()=>select(item)} onMouseMove={()=>setCursor(i)}>
            {!type?<ProjectIcon project={item} size={18}/>:<Icon size={19}/>}
            <span className="row-main"><b className="ellipsis">{item.title}</b><small className="ellipsis">{item.line}</small></span>
            {item.state?<Status state={item.state} size={18}/>:<ChevronRight size={15}/>}
          </button>
        })}
      </div>
      {loading?<div className="loading" role="status">Searching…</div>:found?.error?<p role="alert">{found.error}</p>:
        !results.length&&<Blank title="No matches">Try a project name, PR number or short commit ID.</Blank>}
    </div>
    <footer className="picker-foot"><span><ArrowUp size={14}/><ArrowDown size={14}/> Select</span><span><CornerDownLeft size={14}/> Open</span><span>Esc to close</span></footer>
  </Dialog>
}

function Add(){
  const {data,show,open,refresh,notify,togglePin}=useWorkspace()
  const [existing,kind]=useState(!data.gitEnabled)
  const [name,setName]=useState('')
  const [q,setQ]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const items=data.options.filter(p=>match(q,p.name)&&!data.pins.some(pin=>pin.id===p.id))
  const perform=useSubmission(setBusy,setError)
  function create(e:FormEvent){
    e.preventDefault()
    if(busy)return
    perform(Effect.gen(function*(){
      const p=yield* api<Project>('projects',{name:name.trim()})
      yield* refresh()
      open(p)
      notify('Private repository created.')
    }))
  }
  return <Dialog title="Add project" kind="modal" close={()=>{if(!busy)show(null)}}>
    <div className="dialog-scroll">
      {data.gitEnabled&&<div className="tabs"><button aria-pressed={!existing} onClick={()=>kind(false)}>New repository</button><button aria-pressed={existing} onClick={()=>kind(true)}>Pin existing</button></div>}
      {!existing?<form onSubmit={create} className="form">
        <p className="body-note">Create an empty private Git repository {data.local?'in the local Cloudflare simulator':'in Cloudflare Artifacts'}.</p>
        <label htmlFor="repo-name">Project name</label>
        <input id="repo-name" required value={name} maxLength={52} minLength={3} pattern="[a-z0-9][a-z0-9\-]{1,50}[a-z0-9]" data-focus onChange={e=>setName(e.target.value)} placeholder="project-name" autoComplete="off" autoCapitalize="none"/>
        <p className="hint">Use 3–52 lowercase letters, numbers or internal hyphens.</p>
        {error&&<p className="error" role="alert">{error}</p>}
        <div className="inline-actions"><button type="button" className="button" disabled={busy} onClick={()=>show(null)}>Cancel</button>
          <button className="button primary" disabled={busy||!name.trim()}>{busy?'Creating…':'Create repository'}</button></div>
      </form>:<>
        <p className="body-note">Pin a project to the sidebar. Owned GitHub repositories appear in Projects after sync.</p>
        <Field placeholder="Find a project to pin" focus value={q} change={setQ}/>
        {data.pins.length>=12?<p className="body-note">You have 12 pins. Unpin a project in Projects before adding another.</p>:
          <div className="picker-list">{items.map(p=><button className="option" key={p.id} disabled={busy} onClick={()=>perform(togglePin(p).pipe(Effect.tap(()=>Effect.sync(()=>show(null)))))} ><ProjectIcon project={p} size={18}/><span className="row-main"><b className="ellipsis">{p.name}</b></span><Pin size={16}/></button>)}
            {!items.length&&<Blank title="No matching unpinned projects">Refresh the workspace to pick up newly created projects.</Blank>}</div>}
      </>}
    </div>
  </Dialog>
}

function Access({project}:{project:Project}){
  const {show}=useWorkspace()
  const [scope,setScope]=useState('read')
  const [access,setAccess]=useState<{remote:string;token:string}>()
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const [copied,setCopied]=useState(false)
  const perform=useSubmission(setBusy,setError)
  const dispatch=useAction()
  useEffect(()=>{if(access)return start(after(900_000,()=>{setAccess(undefined);setCopied(false)}))},[access])
  function generate(){
    perform(Effect.gen(function*(){
      setAccess(yield* api<{remote:string;token:string}>('access',{projectId:project.id,scope}))
    }))
  }
  function copyAccess(value:string,isToken:boolean){
    dispatch(copy(value).pipe(Effect.match({
      onSuccess:()=>setCopied(isToken),
      onFailure:()=>setError(isToken?'Clipboard unavailable. Grant clipboard access and retry.':'Could not copy the URL.')
    })))
  }
  const clone='git -c credential.helper= clone '+(access?.remote||'')
  return <Dialog title="Git access" kind="modal" close={()=>show(null)}>
    <div className="dialog-scroll">
      <h3>{project.name}</h3>
      {!access?<div className="form">
        <p className="body-note">Generate a credential scoped to this repository. It expires after 15 minutes.</p>
        <label htmlFor="permissions">Permissions</label><select id="permissions" value={scope} onChange={e=>setScope(e.target.value)}>
          <option value="read">Read only</option><option value="write">Read and write</option></select>
        <div className="inline-actions"><button className="button primary" disabled={busy} onClick={()=>void generate()}>Generate credential</button></div>
      </div>:<>
        <p className="body-note">{scope==='write'?'Read and write':'Read only'} · Valid for 15 minutes. Use <code>x</code> as the username. Paste the temporary password at the Git password prompt.</p>
        <div className="path-line"><code>{clone}</code><CopyButton label="Copy clone command" value={clone}/></div>
        <div className="inline-actions">
          <button className="button" onClick={()=>copyAccess(access.remote,false)}>Copy remote URL</button>
          <button className="button primary" onClick={()=>copyAccess(access.token.split('?')[0],true)}>
            <Copy size={16}/>{copied?'Password copied':'Copy password'}
          </button>
        </div>
        <p className="body-note">Keep the password out of remote URLs and commands. Closing this panel removes it from the page. Clear it from the clipboard after use.</p>
      </>}
      {error&&<p role="alert" className="error">{error}</p>}
    </div>
  </Dialog>
}
function Compose({project,kind}:{project:Project;kind:'pull'|'issue'}){
  const {inspect,show}=useWorkspace()
  const [title,setTitle]=useState('')
  const [body,setBody]=useState('')
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const [branches,setBranches]=useState<string[]>()
  const [base,setBase]=useState(project.branch)
  const [branch,setBranch]=useState('')
  const pull=kind==='pull'
  useEffect(()=>{
    if(!pull)return
    return start(api<{directory:Directory}>('repository',{projectId:project.id}).pipe(Effect.match({
      onSuccess:({directory})=>{
        const names=directory.branches.map(b=>b.name)
        setBranches(names);setBranch(names.find(n=>n!==project.branch)??'')
        if(!names.includes(project.branch))setBase(names[0]||'')
      },
      onFailure:e=>setError(message(e))
    })))
  },[project,pull])
  const perform=useSubmission(setBusy,setError)
  function submit(e:FormEvent){
    e.preventDefault()
    if(busy)return
    perform(Effect.gen(function*(){
      const {id}=yield* api<{id:string}>('threads',{projectId:project.id,kind,title,body,...(pull?{branch,base}:{})})
      inspect({type:kind,id,projectId:project.id,attempt:0})
    }))
  }
  const name=pull?'pull request':'issue'
  return <Dialog title={'New '+name} kind="modal" close={()=>{if(!busy)show(null)}}>
    <div className="dialog-scroll"><form onSubmit={submit} className="form">
      <h3>{project.name}</h3>
      {pull&&(branches&&branches.length>=2?<><label htmlFor="source">Compare</label>
        <select id="source" value={branch} onChange={e=>setBranch(e.target.value)}>{branches.map(n=><option key={n}>{n}</option>)}</select>
        <label htmlFor="base">Into</label><select id="base" value={base} onChange={e=>setBase(e.target.value)}>{branches.map(n=><option key={n}>{n}</option>)}</select>
        <p className="hint">The proposal will capture both current commits.</p>
      </>:<p className="body-note">{!branches?'Reading branches…':'Push two branches with different commits to open a pull request.'}</p>)}
      <label htmlFor="subject">Title</label><input id="subject" value={title} maxLength={400} data-focus onChange={e=>setTitle(e.target.value)} required/>
      <label htmlFor="body">Description</label><textarea id="body" value={body} rows={5} maxLength={8000} onChange={e=>setBody(e.target.value)}/>
      {error&&<p role="alert" className="error">{error}</p>}
      <div className="inline-actions"><button className="button primary" disabled={busy||!title.trim()||pull&&(!branch||branch===base||!base)}>Create {name}</button></div>
    </form></div>
  </Dialog>
}
export function Modals(){
  const {panel,show,data,navigate,sync,logout}=useWorkspace()
  if(!panel)return null
  switch(panel.type){
    case 'search':return <Search/>
    case 'access':return <Access project={panel.entry}/>
    case 'new':return <Add/>
    case 'create':return <Compose project={panel.entry} kind={panel.kind}/>
    case 'source':return <Dialog title={panel.name} className="source" close={()=>show(null)}><div className="dialog-scroll"><pre className="raw">{panel.content}</pre></div></Dialog>
    case 'shortcut':return <Dialog kind="modal" title={data.owner} close={()=>show(null)}>
      <div className="dialog-scroll">
        <button className="option" onClick={()=>navigate('settings')}><Settings size={18}/>Workspace settings</button>
        <button className="option" onClick={()=>{show(null);void sync()}}><RefreshCw size={17}/>Refresh workspace</button>
        {!data.local&&<button className="option" onClick={()=>void logout()}><LogOut size={17}/>Sign out</button>}
      </div></Dialog>
    default:return null
  }
}
