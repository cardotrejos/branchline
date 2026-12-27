import * as Effect from 'effect/Effect'
import {after,copy,start,useAction} from './runtime'
import {useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from 'react'
import type {ReactNode, ComponentProps} from 'react'
import {BookMarked, FolderGit2, Check, CheckCircle2, ChevronDown, Circle, CircleDashed, CircleEllipsis, CircleX, Copy, GitBranch, Link2, MinusCircle, Search, X} from 'lucide-react'
import type {Outcome, Project} from '../shared/model'
import {useWorkspace} from './workspace'

export function Dialog({children,title,link,kind='drawer',close,className=''}:{children:ReactNode;title:string;link?:string;kind?:'drawer'|'modal'|'sidebar';close:()=>void;className?:string}){
  const ref=useRef<HTMLDialogElement>(null)
  const id=useId()
  useLayoutEffect(()=>{
    const dialog=ref.current!
    const trigger=document.activeElement
    dialog.showModal()
    const target=dialog.querySelector<HTMLElement>('[data-focus]')
    target?.focus()
    return ()=>{
      dialog.close()
      if(trigger instanceof HTMLElement && trigger.isConnected)trigger.focus({preventScroll:true})
    }
  },[])
  return <dialog ref={ref} aria-labelledby={id} onCancel={e=>{e.preventDefault();close()}} onClick={e=>{if(e.target===ref.current)close()}} className={kind+' '+className}>
    <div className="dialog-inner">
      <div className="dialog-top"><h2 id={id}>{title}</h2>
        {link&&<CopyButton label="Copy private link" value={link} link/>}
        <IconButton label="Close" onClick={close}><X size={21}/></IconButton>
      </div>
      {children}
    </div>
  </dialog>
}

export function IconButton({label,className='',children,...other}:ComponentProps<'button'>&{label:string}){
  return <button type="button" {...other} title={label} aria-label={label} className={'icon-button '+className}>{children}</button>
}

export const statuses:Record<Outcome,string>={passed:'Passed',failed:'Failed',queued:'Pending',running:'Running',canceled:'Canceled',skipped:'Skipped',unknown:'No result'}
export function Status({state,size=22,labeled=false}:{state:Outcome;size?:number;labeled?:boolean|string}){
  const Glyph={passed:CheckCircle2,failed:CircleX,queued:CircleEllipsis,running:CircleDashed,skipped:MinusCircle,canceled:MinusCircle,unknown:Circle}[state]
  const label=typeof labeled==='string'?labeled:statuses[state]
  return <span role="img" aria-label={label} className={'status '+state+(labeled?' labeled':'')} title={label}><Glyph size={size} className={state==='running'?'spin':''}/>{labeled&&label}</span>
}

export function ProjectIcon({project,plain=false,size=22}:{project:Pick<Project,'source'>;plain?:boolean;size?:number}){
  const Symbol=project.source==='github'?BookMarked:FolderGit2
  return <span className={'project-icon'+(plain?' plain':'')}><Symbol size={size} aria-hidden="true"/></span>
}

export function Branch({name}:{name:string}){return <span className="branch"><GitBranch size={14}/><span className="ellipsis">{name||'—'}</span></span>}

export function History({runs}:{runs:readonly {id:string;state:Outcome}[]}){
  const shown=runs.slice(0,15).reverse()
  if(!shown.length)return <span className="muted small">No recent runs</span>
  const passed=shown.filter(r=>r.state==='passed').length
  const failed=shown.filter(r=>r.state==='failed').length
  const title=passed+' passed and '+failed+' failed in the last '+shown.length+' runs, newest on the right'
  return <span className="history" aria-label={title} title={title} role="img">{shown.map(r=><i key={r.id} className={r.state}/>)}</span>
}

export function Field({value,change,placeholder='Search',focus=false,controls,active}:{value:string;change:(value:string)=>void;placeholder?:string;focus?:boolean;controls?:string;active?:string}){
  return <div className="field"><Search size={17}/><input aria-label={placeholder} placeholder={placeholder} value={value} onChange={e=>change(e.target.value)} data-focus={focus||undefined}
    role={controls?'combobox':undefined} aria-controls={controls} aria-activedescendant={active} aria-expanded={controls?true:undefined} aria-autocomplete={controls?'list':undefined}/>
    {value&&<IconButton label="Clear search" onClick={e=>{e.currentTarget.parentElement?.querySelector('input')?.focus();change('')}}><X size={16}/></IconButton>}</div>
}

export function Select({value,change,label,options,className='',icon}:{value:string;change:(value:string)=>void;label:string;options:[string,string][];className?:string;icon?:ReactNode}){
  const entries=useMemo(()=>options.map(([v,t])=><option key={v} value={v}>{t}</option>),[options])
  return <label className={'select '+(value&&options[0]?.[0]!==value?'selected ':'')+className}>
    {icon}<span className="ellipsis">{options.find(([v])=>v===value)?.[1]??options[0]?.[1]}</span><ChevronDown size={16}/>
    <select aria-label={label} value={value} onChange={e=>change(e.target.value)}>{entries}</select>
  </label>
}

export function CopyButton({value,label='Copy',link=false}:{value:string;label?:string;link?:boolean}){
  const [copied,setCopied]=useState(false)
  const {notify}=useWorkspace()
  const dispatch=useAction()
  useEffect(()=>{if(copied)return start(after(1550,()=>setCopied(false)))},[copied])
  return <IconButton label={copied?'Copied':label} onClick={()=>dispatch(copy(value).pipe(Effect.match({
    onSuccess:()=>setCopied(true),onFailure:()=>notify('Copy failed. Select the text manually.','error')
  })))}>
    {copied?<Check size={17}/>:link?<Link2 size={19}/>:<Copy size={17}/>}</IconButton>
}

export function Blank({title,children}:{title:string;children?:ReactNode}){
  return <div className="empty"><h3>{title}</h3>{children&&<p>{children}</p>}</div>
}
