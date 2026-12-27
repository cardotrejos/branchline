import * as Effect from 'effect/Effect'
import {browser,start} from './runtime'
import {useEffect,useState} from 'react'
import {ChevronRight,FileDiff} from 'lucide-react'
import type {Change,Comparison as Result,Pull} from '../shared/model'
import {api,message} from './api'

type Line={old:number|null;next:number|null;body:string;kind:string}
const patchFor=Effect.fn('review.patch')(function*(pr:Pull,file:Change){
  const [content,{structuredPatch}]=yield* Effect.all([
    api<{original:string;revised:string}>('compare',{id:pr.id,projectId:pr.projectId,path:file.path}),
    browser(()=>import('diff'))
  ],{concurrency:2})
  const patch=structuredPatch(file.path,file.path,content.original,content.revised,undefined,undefined,{context:3,maxEditLength:1200,timeout:150})
  if(!patch)return yield* Effect.fail(Error('This change is too large to render. Compare the pinned commits in a local clone.'))
  const lines:Line[]=[]
  for(const h of patch.hunks){
    let old=h.oldStart,next=h.newStart
    lines.push({old:null,next:null,kind:'hunk',body:'@@ -'+old+','+h.oldLines+' +'+next+','+h.newLines+' @@'})
    for(const body of h.lines){
      const kind=body.startsWith('+')?'added':body.startsWith('-')?'removed':body.startsWith('\\')?'note':'context'
      lines.push({old:kind==='added'||kind==='note'?null:old++,next:kind==='removed'||kind==='note'?null:next++,body,kind})
    }
  }
  return lines
})
function FileChange({change,pr}:{change:Change;pr:Pull}){
  const [expanded,toggle]=useState(false)
  const [lines,setLines]=useState<Line[]>()
  const [error,setError]=useState('')
  useEffect(()=>{
    if(!expanded||lines)return
    setError('')
    return start(patchFor(pr,change).pipe(Effect.match({onSuccess:setLines,onFailure:e=>setError(message(e))})))
  },[expanded,lines,change,pr])
  return <div className="change">
    <button className="job-row" aria-expanded={expanded} onClick={()=>toggle(v=>!v)}>
      <FileDiff size={18}/><b>{change.path}</b><span className={change.state==='Deleted'?'error':change.state==='Added'?'green':'muted'}>{change.state}</span><ChevronRight size={16}/>
    </button>
    {expanded&&(error?<p className="error" role="alert">{error}</p>:!lines?<p className="body-note" role="status">Reading both commits…</p>:<>
      {change.oldMode!==change.newMode&&<p className="mode small muted">Mode {change.oldMode??'—'} → {change.newMode??'—'}</p>}
      {lines.length?<div tabIndex={0} role="region" aria-label={'Diff for '+change.path} className="patch">
        {lines.map((l,i)=><div key={i} className={'patch-line '+l.kind}><span>{l.old}</span><span>{l.next}</span><code>{l.body}</code></div>)}
      </div>:<p className="body-note">No text changes.</p>}
    </>)}
  </div>
}
export function Comparison({pr}:{pr:Pull}){
  const [diff,setDiff]=useState<Result>()
  const [error,setError]=useState('')
  const [count,reload]=useState(0)
  useEffect(()=>{
    setError('')
    return start(api<Result>('compare',{projectId:pr.projectId,id:pr.id}).pipe(Effect.match({onSuccess:setDiff,onFailure:e=>setError(message(e))})))
  },[pr.id,pr.projectId,count])
  return <section>
    <h3 className="subheading">Changed files{diff?' · '+diff.changes.length:''}</h3>
    {error?<p className="body-note">{error} <button className="text-action" onClick={()=>reload(n=>n+1)}>Retry</button></p>:!diff?<p className="body-note">Comparing commits…</p>:<>
      <p className="body-note">{diff.moved?'A branch changed or disappeared. You are reviewing the original commits.':'Comparing the head and base commits recorded when this PR was opened.'}</p>
      {diff.changes.map(change=><FileChange key={change.path} change={change} pr={pr}/>)}
    </>}
  </section>
}
