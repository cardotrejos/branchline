import * as Effect from 'effect/Effect'
import {start} from './runtime'
import {useCallback,useEffect,useRef,useState} from 'react'
import {ChevronRight,File,Folder,GitCommitHorizontal,KeyRound,Plus,RefreshCw,Rocket} from 'lucide-react'
import type {Directory,Project} from '../shared/model'
import {repoUrl} from '../shared/github'
import {api,message} from './api'
import {dateText,age,sections,sourceName,useCatalog,useWorkspace} from './workspace'
import {Blank,Branch,CopyButton,IconButton,ProjectIcon,Select,Status,statuses} from './ui'
import {Listing,PinButton} from './Lists'
import {isSelf} from '../shared/pipeline'
import {tabs,type Catalog} from '../shared/catalog'
import {ProjectCI} from './ProjectCI'
import {External,RunChecks} from './Details'

function Code({project}:{project:Project}){
  const {show,refresh}=useWorkspace()
  const [tree,setTree]=useState<Directory>()
  const [location,setLocation]=useState({branch:'',path:''})
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(true)
  const active=useRef<(()=>void)|undefined>(undefined)
  const request=useCallback((program:Effect.Effect<unknown,Error>)=>{
    active.current?.()
    setBusy(true)
    setError('')
    active.current=start(program.pipe(Effect.match({
      onFailure:e=>{setError(message(e));setBusy(false)},
      onSuccess:()=>setBusy(false)
    })))
  },[])
  const load=useCallback((branch:string,path:string)=>request(Effect.gen(function*(){
    const {directory,project:updated}=yield* api<{directory:Directory;project:Project}>('repository',{projectId:project.id,branch:branch||undefined,path})
    setTree(directory)
    setLocation({branch:branch||directory.branches.find(b=>b.name===updated.branch)?.name||directory.branches[0]?.name||'',path})
    if(updated.head!==project.head||updated.updatedAt!==project.updatedAt)yield* refresh()
  })),[project.id,project.head,project.updatedAt,refresh,request])
  useEffect(()=>{load('','');return ()=>active.current?.()},[load])
  function readFile(path:string){
    const revision=tree?.branches.find(b=>b.name===location.branch)?.hash
    if(!revision)return
    request(Effect.gen(function*(){
      const {content}=yield* api<{content:string}>('file',{projectId:project.id,branch:revision,path})
      show({type:'source',content,name:path})
    }))
  }
  const parts=location.path.split('/').filter(Boolean)
  return <section className="code-tree" aria-busy={busy}>
    <div className="code-tools">
      {tree?.branches.length?<Select label="Branch" options={tree.branches.map(b=>[b.name,b.name])} value={location.branch} change={v=>void load(v,'')}/>:<Branch name={project.branch}/>}
      <IconButton label="Refresh code" onClick={()=>void load(location.branch,location.path)} disabled={busy}><RefreshCw size={17} className={busy?'spin':''}/></IconButton>
      <button className="button" onClick={()=>show({type:'access',entry:project})}><KeyRound size={16}/>Git access</button>
      {!!tree?.branches.length&&<RunChecks project={project} branch={location.branch}/>}
    </div>
    {error&&<p className="error" role="alert">{error}</p>}
    {tree&&!tree.branches.length?<Blank title="Your repository is empty">Use Git access to push your first commit to {project.branch}, then refresh this view.</Blank>:tree?<div className="repo-layout">
      <div>
        <nav className="path-crumbs" aria-label="Directory">
          <button onClick={()=>void load(location.branch,'')}>{project.name}</button>
          {parts.map((part,i)=><span key={i}> / <button onClick={()=>void load(location.branch,parts.slice(0,i+1).join('/'))}>{part}</button></span>)}
        </nav>
        {tree.files.map(f=>{
          const folder=f.kind==='tree'
          const Glyph=folder?Folder:File
          const path=location.path&&!f.path.startsWith(location.path+'/')?location.path+'/'+f.path:f.path
          return <button key={f.path} disabled={busy} className="file-row" onClick={()=>folder?void load(location.branch,path):void readFile(path)}>
            <Glyph size={19}/><span className="ellipsis">{f.path.split('/').at(-1)}</span>
            {folder?<ChevronRight size={15}/>:<span className="small muted">{f.size===undefined?'':f.size.toLocaleString()+' B'}</span>}
          </button>
        })}
        {tree.truncated&&<p className="body-note">This listing is partial. Clone the repository for the full history and tree.</p>}
      </div>
      <div><h3>Recent commits</h3>
        {tree.commits.map(c=><div key={c.hash} className="commit-row"><GitCommitHorizontal size={18}/><div>
          <b>{c.title}</b><span>{c.author} · <time title={dateText(c.at)}>{age(c.at,true)}</time></span>
          <span className="commit"><code>{c.hash.slice(0,8)}</code><CopyButton value={c.hash} label="Copy commit"/></span>
        </div></div>)}
      </div>
    </div>:busy?<div className="loading" role="status">Loading the repository…</div>:null}
  </section>
}

function Production({pipeline,ci}:{pipeline:NonNullable<Catalog['pipeline']>;ci?:Catalog['ci']}){
  const {inspect}=useWorkspace()
  const {latest,live}=pipeline
  if(!latest)return <p className="body-note">Push to main to start the first production build.</p>
  const summary=latest.state==='queued'?latest.detail||'Queued':latest.state==='passed'?
    latest.stages.some(s=>s.name==='Deploy with Alchemy')?'Deployed':'Checks passed':
    [statuses[latest.state],latest.detail].filter(Boolean).join(' · ')
  return <section className="production" aria-label="Production pipeline">
    <div className="production-head">
      <button className="context-link" onClick={()=>inspect(latest.ref)}>
        <Status state={latest.state} size={19}/><strong>Latest run #{latest.number}</strong> <code>{latest.sha.slice(0,8)}</code>
      </button>
      {live&&<button className="context-link live-release" onClick={()=>inspect(live.ref)}>
        <Rocket size={16}/> {ci?'Last verified':'Production'} <code>{live.sha.slice(0,8)}</code><ChevronRight size={15}/>
      </button>}
    </div>
    <button className="pipeline-track" onClick={()=>inspect(latest.ref)} aria-label={'Open run #'+latest.number+' · '+summary}>
      {latest.stages.map(stage=><span key={stage.name} className={'segment '+stage.state}
        title={stage.name+' · '+statuses[stage.state]}/>)}
    </button>
    <div className="production-caption">
      <span aria-live="polite">{summary}</span>
      <span>{ci?'Branchline CI · Cloudflare':'Cloudflare · Deploy on push to main'}</span>
    </div>
  </section>
}

export function ProjectPage(){
  const {navigate,show,data,params}=useCatalog()
  const p=data.project
  if(!p)return <Blank title="Project unavailable"><button className="text-action" onClick={()=>navigate('projects')}>Return to projects</button></Blank>
  if(p.id!==params.project)return <div className="loading" role="status">Loading project…</div>
  const native=p.source==='artifacts'
  const views=tabs(p)
  // The URL changes synchronously. Never allow actions on rows from
  // the last tab while a new catalog is in flight.
  const current=views.find(t=>t===params.tab)??views[0]
  const loading=current!==data.tab
  const {counts}=data
  const latest=data.pipeline?.latest
  return <div className="project-view">
    <button className="breadcrumbs" onClick={()=>navigate('projects')}>Projects <ChevronRight size={15}/></button>
    <div className="project-top">
      <div className="project-name"><ProjectIcon project={p} size={27}/><h1>{p.name}</h1><PinButton project={p}/></div>
      {!loading&&isSelf(p)&&current==='runs'&&<RunChecks key={p.id} project={p} branch={p.branch}
        active={latest&&['queued','running'].includes(latest.state)?latest.ref:undefined}/>}
      {p.source==='github'&&<External href={repoUrl(p)}>Open on GitHub</External>}
      {!loading&&native&&(current==='pulls'||current==='issues')&&<button className="button primary" onClick={()=>show({type:'create',entry:p,kind:current==='pulls'?'pull':'issue'})}><Plus size={17}/>New {current==='pulls'?'pull request':'issue'}</button>}
    </div>
    <div className="project-meta">
      <Branch name={p.branch}/><span>{sourceName[p.source]}</span><span>{p.private?'Private':'Public'}</span>
      {p.language&&<span>{p.language}</span>}{p.fork&&<span>Fork</span>}{p.archived&&<span>Archived</span>}
    </div>
    <nav className="tabs project-tabs" aria-label="Project views">
      {views.map(t=><button key={t} aria-pressed={t===current} onClick={()=>navigate('project',{project:p.id,tab:t})}>
        {t==='code'?'Code':sections[t]}{t!=='code'&&<span>{counts[t]}</span>}
      </button>)}
    </nav>
    {loading?<div className="loading" role="status">Loading {current==='code'?'code':sections[current].toLowerCase()}…</div>:<>
    {data.ci&&<ProjectCI key={p.id} project={p} ci={data.ci}/>}
    {data.pipeline&&<Production pipeline={data.pipeline} ci={data.ci}/>}
    {current==='code'?<Code project={p} key={p.id}/>:<Listing key={p.id+current} section={current} project={p}/>}
    </>}
  </div>
}
