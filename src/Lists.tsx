import * as Effect from 'effect/Effect'
import {useAction} from './runtime'
import {useState} from 'react'
import {ChevronLeft, ChevronRight, CircleDot, GitPullRequest, GitPullRequestDraft, Pin, PinOff, Rocket, X} from 'lucide-react'
import type {Project} from '../shared/model'
import {pageSize,type CatalogRow,type ListPage} from '../shared/catalog'
import {reference} from '../shared/overview'
import {age,dateText,duration,fmt,readable,sections,sourceName,useCatalog,useWorkspace} from './workspace'
import type {Query} from './workspace'
import {Blank, Field, History, IconButton, ProjectIcon, Select, Status, statuses} from './ui'
import {ProjectSelect} from './Overview'

const types:Record<ListPage,string>={projects:'project',pulls:'pull request',runs:'run',deployments:'deployment',issues:'issue'}
const outcomes:[string,string][]=[['','All statuses'],['passed','Passed'],['failed','Failed'],['running','Running'],['queued','Pending'],['canceled','Canceled'],['skipped','Skipped'],['unknown','No result'],['other','Other outcomes']]
const filters:Record<ListPage,[string,string][]>={
  projects:[['','All projects'],['pinned','Pinned'],['active','With CI'],['enabled','Branchline enabled'],
    ['paused','Branchline paused'],['unconfigured','Without Branchline'],['artifacts','Cloudflare Git'],['local','Local CLI'],['github','GitHub'],['private','Private'],['public','Public'],['fork','Forks'],['archived','Archived']],
  pulls:[['','Open'],['blocked','Blocked'],['failed','Checks failed'],['passed','Checks passed'],['requested','Review required'],['approved','Approved'],['changes','Changes requested'],['draft','Draft'],['conflicted','Conflicts'],['unknown','No result'],['closed','Closed in Branchline']],
  runs:[...outcomes,['branchline','Branchline CI'],['github','GitHub Actions']],
  deployments:[...outcomes,['alchemy','Alchemy']],
  issues:[['','Open'],['own','Opened by me'],['discussion','With comments'],['closed','Closed in Branchline']]
}
const headings={
  projects:['Project','Recent CI','Open PRs','Updated',''],
  runs:['Workflow','Project','Duration','Started','Status'],
  deployments:['Environment','Project','Commit','Created','Status'],
  pulls:['Pull request','Project','Review','Updated','Checks'],
  issues:['Issue','Project','Comments','Updated','']
}
export function PinButton({project}:{project:Project}){
  const {data,togglePin}=useWorkspace()
  const dispatch=useAction()
  const [busy,setBusy]=useState(false)
  const pinned=data.pins.some(p=>p.id===project.id)
  const Glyph=pinned?PinOff:Pin
  return <IconButton className={'pin '+(pinned?'is-pinned':'')} disabled={busy} aria-pressed={pinned}
    label={(pinned?'Unpin ':'Pin ')+project.name} onClick={()=>{
      setBusy(true)
      dispatch(togglePin(project).pipe(Effect.ensuring(Effect.sync(()=>setBusy(false)))))
    }}>
    <Glyph size={18}/>
  </IconButton>
}

function Entry({item}:{item:CatalogRow}){
  const {open,inspect}=useWorkspace()
  if(item.type==='project'){
    const p=item.entry
    return <div className="catalog-line"><button className="listing entry project-entry" onClick={()=>open(p)}>
      <ProjectIcon project={p}/><span className="row-main"><b className="ellipsis">{p.name}</b>
        <span className="meta ellipsis">{[p.archived?'Archived':p.private?'Private':'Public',
          item.ci==='enabled'?'Branchline CI':item.ci==='paused'?'CI paused':null,p.language,p.branch,sourceName[p.source]].filter(Boolean).join(' · ')}</span>
      </span>
      <span className="list-history"><History runs={item.history}/></span>
      <span className="value num">{item.pulls}</span>
      <time title={dateText(p.updatedAt)}>{age(p.updatedAt,true)}</time></button><PinButton project={p}/></div>
  }
  const entry=item.entry
  const issue=item.type==='issue'
  const run=item.type==='run'
  const dep=item.type==='deployment'
  const Icon=dep?Rocket:issue?CircleDot:item.type==='pull'&&item.entry.draft?GitPullRequestDraft:GitPullRequest
  const state=run||dep?item.entry.state:item.type==='pull'?item.entry.checks:null
  const title=run?(item.entry.source==='branchline'?item.entry.title:item.entry.name):
    dep?item.entry.environment+(item.entry.url?' · Alchemy':''):item.entry.title
  const time=run?item.entry.startedAt:dep?item.entry.createdAt:entry.updatedAt
  const detail=run?'#'+item.entry.number+' · '+(item.entry.branch||'No branch')+' · '+item.entry.sha.slice(0,7):
    dep?item.entry.branch||item.entry.actor||'Deployment':'#'+item.entry.number+' · '+(item.entry.author??'Unknown author')
  const value=run?duration(item.entry.duration):dep?item.entry.sha?.slice(0,7)||'—':issue?String(item.entry.comments):item.decision
  return <div className="catalog-line">
    <button className="listing entry" onClick={()=>inspect(reference(item))}>
      {run?<Status state={item.entry.state} size={22}/>:<Icon size={21} className={dep?'muted':'green'}/>}
      <span className="row-main"><b title={title} className="ellipsis">{title}</b>
        <span title={detail} className="meta ellipsis"><span className="narrow-name">{item.projectName} · </span>{detail}</span>
      </span>
      <span className="repo-name ellipsis" title={item.projectName}>{item.projectName}</span>
      <span className={'value ellipsis '+(dep?'code-value':'')} title={value}>{value}</span>
      <time title={dateText(time)}>{age(time,true)}</time>
      {state?<span className="row-state">{run||dep?<span className={'status '+state}>{statuses[state]}</span>:<Status state={state} size={20}/>}</span>:<ChevronRight size={17} className="muted"/>}
    </button>
  </div>
}
export function Listing({section,project}:{section:ListPage;project?:Project}){
  const {page,params,navigate,data}=useCatalog()
  const {q='',status='',date='',period=''}=params
  const id=project?.id||params.project
  const change=(values:Query)=>navigate(page,{...params,...values,offset:undefined},true)
  if(!data.listing||data.listing.section!==section)return null
  const {rows,total,from,average,hasClosed}=data.listing
  const pager=(step:number)=>{
    navigate(page,{...params,offset:String(from+step*pageSize)},true)
    window.scrollTo(0,0)
  }
  const name=types[section]+(total===1?'':'s')
  const messages=filters[section].filter(([key])=>!data.personal||!['enabled','paused','unconfigured','artifacts','local','branchline','alchemy'].includes(key)).filter(([key])=>key!=='closed'||project?.source==='artifacts'||hasClosed)
  return <section className={'listing-page '+section} aria-label={sections[section]+' list'}>
    <div className="tools">
      <Field placeholder={section==='runs'?'Search workflows or commits':'Search '+sections[section].toLowerCase()} value={q} change={q=>change({q:q.slice(0,512)})}/>
      {messages.length>1&&<Select label={section==='projects'?'Project type':'Status'} options={messages} value={status} change={status=>change({status})}/>}
      {section!=='projects'&&!project&&<ProjectSelect/>}
      {(date||period)&&<button className="button clear-period" onClick={()=>change({date:'',period:''})}>{date&&/^\d{4}-\d\d-\d\d$/.test(date)?readable(date)+' UTC':'Last '+period+' days'} <X size={14}/></button>}
      <span role="status" className="result-count">{average!==null&&<span>Avg. {duration(average)} · </span>}{fmt(total)} {name}</span>
    </div>
    {rows.length>0?<><div className="listing labels" aria-hidden="true">{headings[section].map((h,i)=><span key={i}>{h}</span>)}</div>
      {rows.map(item=><Entry key={item.entry.id} item={item}/>)}
      {total>pageSize&&<div className="pagination"><span>{from+1}–{Math.min(total,from+pageSize)} of {fmt(total)}</span>
        <button className="button" onClick={()=>pager(-1)} disabled={from===0}><ChevronLeft size={17}/> Previous</button>
        <button className="button" onClick={()=>pager(1)} disabled={from+pageSize>=total}>Next <ChevronRight size={17}/></button>
      </div>}</>:<Blank title={'No '+name+' found'}>
      {(q||status||(!project&&id)||date||period)?<button className="text-action" onClick={()=>change({q:'',status:'',project:project?.id,date:'',period:''})}>Clear filters</button>:project?'No '+name+' recorded for this project yet.':'New items will appear after the next sync.'}
    </Blank>}
  </section>
}
