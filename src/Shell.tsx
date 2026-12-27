import * as Effect from 'effect/Effect'
import {after,start} from './runtime'
import {useEffect,useState} from 'react'
import {ChevronDown, CircleAlert, Command, GitPullRequest, House, InfinityIcon, Layers, Menu, Plus, RefreshCw, Rocket, Search, Settings, X} from 'lucide-react'
import {CIChooser} from './ProjectCI'
import {Brand} from './Lock'
import {age, dateText,linkTo,progressLabel,sections,useWorkspace} from './workspace'
import type {Section} from './workspace'
import {Dialog,IconButton,ProjectIcon} from './ui'

const items=[['overview',House],['projects',Layers],['pulls',GitPullRequest],['runs',InfinityIcon],['deployments',Rocket],['issues',CircleAlert]] as const
function Navigation({close}:{close:()=>void}){
  const {data:{owner,openPulls,pins},page,navigate,show,params}=useWorkspace()
  const selected=page==='project'?'projects':page
  const go=(target:Section)=>{close();navigate(target)}
  return <div className="sidebar-content">
    <button className="brand-link" onClick={()=>go('overview')}><Brand/></button>
    <button className="sidebar-search" onClick={()=>{close();show({type:'search'})}}><Search size={19}/>Search<span className="hotkey"><Command size={14}/> K</span></button>
    <div className="nav-scroll">
      <nav aria-label="Workspace">
        {items.map(([key,Icon])=><a href={linkTo(key)} key={key} className="nav-line" aria-current={selected===key?'page':undefined} onClick={e=>{if(e.metaKey||e.ctrlKey)return;e.preventDefault();go(key)}}>
          <Icon size={21}/><span>{sections[key]}</span>{key==='pulls'&&<span className="count">{openPulls}</span>}
        </a>)}
      </nav>
      {pins.length>0&&<nav className="pinned" aria-label="Pinned projects">
        <h3>Pinned</h3>
        {pins.map(project=><a key={project.id} className="nav-line" href={linkTo('project',{project:project.id})} title={project.name}
          aria-current={page==='project'&&params.project===project.id?'page':undefined} onClick={e=>{if(e.metaKey||e.ctrlKey)return;e.preventDefault();close();navigate('project',{project:project.id})}}>
          <ProjectIcon project={project} plain/><span className="ellipsis">{project.name}</span></a>)}
      </nav>}
    </div>
    <div className="sidebar-bottom">
      <button className="nav-line" aria-current={page==='settings'?'page':undefined} onClick={()=>go('settings')}><Settings size={22}/>Settings</button>
      <button className="profile" onClick={()=>{close();show({type:'shortcut'})}} title="Workspace menu">
        <span className="avatar" aria-hidden="true">{owner.slice(0,2).toUpperCase()}</span><b className="ellipsis">{owner}</b><ChevronDown size={17}/>
      </button>
    </div>
  </div>
}
export function Sidebar(){
  const {show,navigate}=useWorkspace()
  const [mobile,setMobile]=useState(false)
  useEffect(()=>{
    const m=matchMedia('(min-width: 901px)')
    const resize=()=>{if(m.matches)setMobile(false)}
    m.addEventListener('change',resize)
    return ()=>m.removeEventListener('change',resize)
  },[])
  return <>
    <aside className="desktop-nav"><Navigation close={()=>{}}/></aside>
    <header className="mobile-head"><IconButton label="Open navigation" onClick={()=>setMobile(true)}><Menu size={24}/></IconButton>
      <button onClick={()=>navigate('overview')}><Brand/></button>
      <IconButton label="Search" className="mobile-search" onClick={()=>show({type:'search'})}><Search size={19}/></IconButton>
    </header>
    {mobile&&<Dialog title="Navigation" kind="sidebar" close={()=>setMobile(false)}><Navigation close={()=>setMobile(false)}/></Dialog>}
  </>
}
export function Header(){
  const {page,data:{lastImport,personal,sync:status},show,sync,syncing,progress,live}=useWorkspace()
  const [,tick]=useState(0)
  useEffect(()=>start(Effect.forever(after(60_000,()=>tick(v=>v+1)))),[])
  const stamp=lastImport
  const when=stamp?age(stamp,true):''
  const text=syncing?(progress?progressLabel(progress):'Syncing…'):status.error?'Sync failed':!stamp?'Refresh':
    !status.connected?'Saved '+(when==='now'?'just now':when):when==='now'?'Synced just now':'Synced '+when
  return <header className="topbar">
    <h1>{sections[page]}</h1>
    <div className="header-actions">
      <button className={'sync'+(status.error?' error':'')} title={(live?'Live dashboard. ':'Reconnecting to live updates. ')+(stamp?'Last GitHub sync '+dateText(stamp)+'. ':'')+(status.connected?'Refresh from GitHub':'Open GitHub connection settings')} aria-label={'Refresh workspace. '+text} onClick={()=>void sync()} disabled={syncing}>
        <RefreshCw size={20} className={syncing?'spin':''}/><span>{text}</span>
      </button>
      {page==='runs'&&!personal&&<CIChooser/>}
      {(page==='overview'||page==='projects') &&<button className="button primary add-project" aria-label={personal?'Pin project':'Add project'} onClick={()=>show({type:'new'})}><Plus size={20}/><span>{personal?'Pin project':'Add project'}</span></button>}
    </div>
  </header>
}

export function Toast({message,kind,dismiss}:{message:string;kind?:string;dismiss:()=>void}){
  return <div className={'toast '+(kind??'')} role={kind==='error'?'alert':'status'}>{message}<button aria-label="Dismiss notification" onClick={dismiss}><X size={17}/></button></div>
}
