import * as Arr from 'effect/Array'
import {useMemo,useState,useSyncExternalStore} from 'react'
import {ArrowUpRight, CircleX, GitBranch, GitPullRequest, Rocket, ShieldCheck} from 'lucide-react'
import type {OverviewData} from '../shared/overview'
import {ranges} from '../shared/activity'
import type {Period} from '../shared/activity'
import {age,dateText,fmt,readable,useWorkspace} from './workspace'
import {Blank, Select, Status} from './ui'

const series=['passed','failed','other'] as const
const captions={passed:'Passed',failed:'Failed',other:'Other'}
const compact=matchMedia('(max-width: 710px), (pointer: coarse)')
const observe=(listener:()=>void)=>{compact.addEventListener('change',listener);return ()=>compact.removeEventListener('change',listener)}
const tabs=[['','All'],['approval','Approvals'],['run','Failed CI'],['pull','Blocked PRs'],['deployment','Deployments']] as const

function Chart({days,buckets}:{days:Period;buckets:OverviewData['activity']['buckets']}){
  const {params,navigate}=useWorkspace()
  const touch=useSyncExternalStore(observe,()=>compact.matches)
  const [focus,setFocus]=useState(-1)
  const peak=Math.max(4,...buckets.map(b=>b.total))
  const unit=[1,2,4,5,10,20,25,50,100,200,500,1000,2000,5000].find(n=>n*7>=peak)??10000
  const maximum=Math.ceil(peak/unit)*unit
  const lineCount=maximum/unit
  const active=buckets[focus]
  return <>
    <div className="chart" role="group" aria-label="Workflow outcomes by UTC date">
      <div className="plot">
        <div className="grid-lines" aria-hidden="true">{Array.from({length:lineCount+1},(_,i)=><div key={i} style={{bottom:(i*100/lineCount)+'%'}}><span>{i*unit}</span></div>)}</div>
        <div className="columns">
          {buckets.map((b,i)=>{
            const last=i===buckets.length-1
            const label=!i||i===Math.floor((days-1)/2)||last
            const bars=<>
              <span className="stack" style={{height:(b.total*100/maximum)+'%'}}>
                {series.map(s=>b[s]>0?<span key={s} className={'bar '+s} style={{flex:b[s]}}/>:null)}
              </span>
              {label&&<span className="x-label">{readable(b.date)}</span>}
            </>
            if(touch)return <span key={b.date} className="column" aria-hidden="true">{bars}</span>
            return <button key={b.date} className={'column '+(focus===i?'pointed':'')} onMouseEnter={()=>setFocus(i)}
              onMouseLeave={()=>setFocus(-1)} onFocus={()=>setFocus(i)} onBlur={()=>setFocus(-1)}
              onClick={()=>navigate('runs',{project:params.project,date:b.date})}
              aria-label={readable(b.date)+' · '+b.passed+' passed, '+b.failed+' failed, '+b.other+' other. Open runs.'}>
              {bars}
            </button>
          })}
        </div>
        {active&&<div className={'chart-tooltip '+(focus<days/2?'rightward':'leftward')} style={{left:'clamp(0px, '+((focus+.5)*100/days)+'%, 100%)'}}>
          <strong>{readable(active.date)} · {active.total} runs</strong>
          {series.map(k=><span key={k}><i className={k}/>{captions[k]} <b>{active[k]}</b></span>)}
        </div>}
        {buckets.every(b=>!b.total)&&<span className="no-data">No runs in this period</span>}
      </div>
    </div>
    <div className="legend">{series.map(k=><button key={k} title={k==='other'?'Pending, canceled, skipped or unknown':'View '+k+' workflows'} onClick={()=>navigate('runs',{project:params.project,status:k,period:String(days)})}><i className={k}/>{captions[k]}</button>)}</div>
    {touch&&<Select label="Open runs by day" className="date-select" value="" change={date=>{if(date)navigate('runs',{project:params.project,date})}}
      options={[[ '', 'Open runs by day' ],...Arr.reverse(buckets).map(b=>[b.date,readable(b.date)+' · '+b.passed+' passed, '+b.failed+' failed, '+b.other+' other'] as [string,string])]}/>}
  </>
}

function Activity({stats,days}:{stats:OverviewData['activity'];days:Period}){
  const {navigate,params}=useWorkspace()
  const rate=stats.rate
  const metrics=[
    {name:'Workflow runs',value:fmt(stats.count),status:'',help:'All recorded runs, including canceled and skipped workflows'},
    {name:'Pass rate',value:rate==null?'—':rate.toFixed(1)+'%',status:'passed',help:stats.passed+' passed out of '+(stats.passed+stats.failed)+' passed or failed runs'},
    {name:'Failed runs',value:fmt(stats.failed),status:'failed',help:'View failed runs for this period'}
  ]
  return <section className="activity">
    <div className="activity-title"><h2>CI activity</h2>
      <Select label="Activity period" options={ranges.map(n=>[String(n),'Last '+n+' days'])} value={String(days)} change={v=>navigate('overview',{...params,period:v},true)}/>
    </div>
    <Chart key={days} days={days} buckets={stats.buckets}/>
    <div className="metrics">{metrics.map(m=><button key={m.name} title={m.help} className="metric" onClick={()=>navigate('runs',{project:params.project,status:m.status,period:String(days)})}>
      <span>{m.name}</span><strong>{m.value}</strong></button>)}</div>
  </section>
}
function AttentionLine({item}:{item:OverviewData['rows'][number]}){
  const {inspect}=useWorkspace()
  const {ref,project,title:name,label:identifier}=item
  const review=item.reason==='Approval required'||item.reason==='Verify deployment'
  const Icon=review?ShieldCheck:ref.type==='run'?CircleX:ref.type==='pull'?GitPullRequest:Rocket
  const warm=review||ref.type==='pull'&&item.reason!=='Checks failed'
  return <button className={'queue-row '+(warm?'warning':'')} onClick={()=>inspect(ref)}>
    <Icon size={26} className="queue-symbol"/>
    <span className="subject"><b title={name}>{name}</b><span className="meta"><span className="ellipsis">{project}</span>{identifier&&<>· <span className="ellipsis">{identifier}</span></>}</span></span>
    <span className="reason">{item.reason}</span>
    <time title={dateText(item.at)}>{age(item.at)}</time>
  </button>
}

export function ProjectSelect({label='Filter by project',withIcon=false}:{label?:string;withIcon?:boolean}){
  const {page,params,navigate,data:{options}}=useWorkspace()
  const choices=useMemo<[string,string][]>(()=>[['','All projects'],...options.map(p=>[p.id,p.name] as [string,string])],[options])
  return <Select className="project-select" label={label} icon={withIcon?<GitBranch size={20}/>:null}
    options={choices} value={params.project??''}
    change={project=>navigate(page,{...params,project,take:undefined,offset:undefined},true)}/>
}

function AttentionQueue({view}:{view:OverviewData}){
  const {params,navigate}=useWorkspace()
  const {rows,totals,query}=view
  const filter=query.kind
  const count=totals[filter||'all']??0
  return <section className="queue">
    <div className="queue-head">
      <h2 title="Deployment decisions, blocked pull requests, failed checks and releases over 30 days">Needs attention <span>{totals.all}</span></h2>
      <ProjectSelect withIcon/>
    </div>
    <div className="tabs queue-tabs" role="group" aria-label="Attention filters">
      {tabs.filter(([id])=>id!=='approval'||totals.approval||filter===id).map(([id,label])=><button key={id} aria-pressed={filter===id}
        onClick={()=>navigate('overview',{...params,status:id,take:undefined},true)}>
        {label} <span>{totals[id||'all']??0}</span>
      </button>)}
    </div>
    {rows.map(item=><AttentionLine item={item} key={item.ref.type+item.ref.id}/>)}
    {!rows.length&&<Blank title={filter==='approval'?'No pending approvals':filter==='deployment'?'No recent deployment failures':filter==='run'?'No unresolved CI failures':filter==='pull'?'No blocked pull requests':'Nothing needs attention'}>
      {filter==='approval'?'Verified builds will appear here when you choose review before deployment.':filter==='pull'?'Drafts and PRs without a result stay in Pull requests.':filter==='deployment'?'The latest attempt per environment is checked across the last 30 days.':filter==='run'?'The queue checks default branch workflows over 30 days. PR checks appear with their pull request.':'Open PR blockers and the last 30 days of CI and deployment failures appear here.'}
    </Blank>}
    {count>7&&<button className="text-action show-more" onClick={()=>navigate('overview',{...params,take:rows.length>=count?undefined:String(rows.length+7)},true)}>{rows.length>=count?'Show less':'Show more'}</button>}
  </section>
}

export function Overview({view}:{view:OverviewData}){
  const {navigate,inspect}=useWorkspace()
  const id=view.query.project
  const deployments=view.recent
  return <div className="overview">
    <AttentionQueue view={view}/>
    <div className="rail">
      <Activity stats={view.activity} days={Number(view.query.days) as Period}/>
      <section className="recent">
        <button className="section-link" onClick={()=>navigate('deployments',{project:id})} aria-label="Recent deployments, view all">
          <span>Recent deployments</span><ArrowUpRight size={22}/>
        </button>
        {deployments.map(d=><button key={d.ref.id} className="recent-row" onClick={()=>inspect(d.ref)}>
          <Status state={d.state} size={25}/><span className="row-main"><b className="ellipsis">{d.project}</b>
          <span className="ellipsis">{d.environment}</span></span><time title={dateText(d.at)}>{age(d.at)}</time>
        </button>)}
        {!deployments.length&&<Blank title="No deployments recorded">Deployment attempts will appear after the next project sync.</Blank>}
      </section>
    </div>
  </div>
}
