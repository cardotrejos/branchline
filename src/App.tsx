import * as Effect from 'effect/Effect'
import * as Result from 'effect/Result'
import * as Semaphore from 'effect/Semaphore'
import {start,after,useAction} from './runtime'
import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {noReads,recordRead} from '../shared/timing'
import type {syncReport} from '../shared/overview'
import {readHash,selectionHash,reference,resolveSelection,type Brief,type OverviewQuery,type Selection} from '../shared/overview'
import {api,readSync,catalogKey,load,overviewKey,ApiError,message,type Current} from './api'
import {useLive} from './live'
import {Lock,Brand} from './Lock'
import {Header,Sidebar,Toast} from './Shell'
import {Overview} from './Overview'
import {Listing} from './Lists'
import {Details} from './Details'
import {ProjectPage} from './Project'
import {Settings} from './Settings'
import {Modals} from './Modals'
import {Context,linkTo,locationState,sections} from './workspace'
import type {Panel,Section,Query} from './workspace'
import './frame.css'
import './overview.css'
import './lists.css'
import './dialog.css'

type Notice={message:string;kind?:'error'}
type Intent=Panel|{type:'inspect';ref:Selection}
function fromFragment():Intent|null{
  const ref=readHash(location.hash)
  return ref?{type:'inspect',ref}:null
}
function selection(panel:Panel|null){
  if(panel&&(panel.type==='pull'||panel.type==='issue'||panel.type==='deployment'||panel.type==='run'))return reference(panel)
  return null
}

function queryFor(params:Query,focus:Selection|null):OverviewQuery{
  const {status,period,project,take}=params
  return {
    project:project&&/^[a-zA-Z0-9-]{1,100}$/.test(project)?project:'',
    days:period==='30'||period==='7'?period:'14',
    kind:status==='deployment'||status==='run'||status==='pull'||status==='approval'?status:'',
    take:take&&/^[1-9]\d{0,4}$/.test(take)?take:'7',
    focus
  }
}

export function App({initialError=''}:{initialError?:string}){
  const [loginError,setLoginError]=useState(initialError)
  const [view,setView]=useState<Current>()
  const [state,setState]=useState('loading')
  const [notice,setNotice]=useState<Notice>()
  const [intent,setIntent]=useState<Intent|null>(fromFragment)
  const [{page,params},setLocation]=useState(locationState)
  const [busy,setBusy]=useState(false)
  const [reporting,setReporting]=useState<typeof syncReport.Type>()
  const [samples,setSamples]=useState(noReads)
  const current=useRef<Current|null>(null)
  const locked=useRef(false)
  const manualSync=useRef(false)
  const generation=useRef(0)
  const [reader]=useState(()=>Semaphore.makeUnsafe(1))
  const notify=useCallback((message:string,kind?:'error')=>setNotice({message,kind}),[])
  useEffect(()=>{
    if(view&&loginError){notify(loginError,'error');setLoginError('')}
  },[view,loginError,notify])
  const dispatch=useAction()
  const query=useMemo(()=>queryFor(params,intent?.type==='inspect'?intent.ref:null),[params,intent])
  const key=page==='overview'?overviewKey(query):catalogKey(page,params,query.focus)
  const target=useRef(key)
  const signOut=useCallback(()=>{
    locked.current=true
    manualSync.current=false
    generation.current++
    current.current=null
    setState('signin')
    setView(undefined)
    setReporting(undefined)
    setSamples(noReads)
    setIntent(fromFragment())
    setNotice(undefined)
  },[])
  const read=useCallback(()=>reader.withPermit(Effect.gen(function*(){
    if(locked.current)return
    const version=generation.current
    const previous=current.current
    const began=performance.now()
    const result=yield* Effect.result(load(target.current,previous).pipe(Effect.timeout(30_000)))
    if(version!==generation.current)return
    if(Result.isSuccess(result)){
      const latest=result.success
      if(previous!==latest){
        const ms=performance.now()-began
        const kind=latest.data.detail?'detail':latest.kind==='overview'?'overview':'list'
        setSamples(old=>recordRead(old,kind,ms))
      }
      current.current=latest
      setView(latest)
      setState('')
      if(previous?.data.sync.requested&&!latest.data.sync.requested){
        if(latest.data.sync.error)notify('Sync failed. Your saved data is still available.','error')
        else if(manualSync.current)notify('GitHub projects updated.')
        manualSync.current=false
      }
      return latest
    }
    const error=result.failure
    if(error instanceof ApiError&&error.status===401)signOut()
    else{
      setState(message(error))
      notify(message(error),'error')
    }
  })),[reader,signOut,notify])
  useLayoutEffect(()=>{
    generation.current++
    target.current=key
    const stop=start(read())
    return ()=>{generation.current++;stop()}
  },[key,read])
  useEffect(()=>{
    if(page==='overview'&&view?.data.personal&&!view.data.lastImport&&!view.data.sync.connected&&!intent)
      navigate('settings',{},true)
  },[page,view,intent])
  const live=useLive(!!view,read,signOut)
  const catalog=view?.kind==='catalog'&&view.data.page===page?view.data:null
  const home=view?.kind==='overview'?view.data:null
  const summary=view?.data
  const evidence=summary?.detail
  const panel=intent?.type==='inspect'?
    view?.key===key&&evidence?resolveSelection(evidence,intent.ref):null:intent
  const present=useCallback((selected:Intent|null)=>{
    const url=new URL(location.href)
    url.hash=selected?.type==='inspect'?selectionHash(selected.ref):''
    if(url.href!==location.href)history.replaceState(null,'',url)
    setIntent(selected)
  },[])
  const show=useCallback((action:Panel|null)=>{
    const ref=selection(action)
    present(ref?{type:'inspect',ref}:action)
  },[present])
  useEffect(()=>{
    if(view?.key===key&&intent?.type==='inspect'&&!evidence){
      show(null)
      notify('This item or attempt is no longer in the current snapshot.')
    }
  },[view,key,intent,evidence,show,notify])
  useEffect(()=>{if(notice)return start(after(5500,()=>setNotice(undefined)))},[notice])
  useLayoutEffect(()=>{
    const back=()=>{setLocation(locationState());setIntent(fromFragment())}
    const keydown=(e:KeyboardEvent)=>{
      if(e.key==='Escape'&&!document.querySelector('dialog[open]'))show(null)
      if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'&&view){
        e.preventDefault()
        if(!document.querySelector('dialog[open]'))show({type:'search'})
        else if(panel?.type==='search')show(null)
      }
    }
    window.addEventListener('popstate',back)
    window.addEventListener('hashchange',back)
    window.addEventListener('keydown',keydown)
    return ()=>{
      window.removeEventListener('popstate',back)
      window.removeEventListener('hashchange',back)
      window.removeEventListener('keydown',keydown)
    }
  },[view,panel,show])
  useEffect(()=>{
    document.title=(view?(page==='project'?catalog?.project?.name??'Project':sections[page]):'Sign in')+' · Branchline'
  },[page,view,catalog])
  useEffect(()=>{
    const requested=summary?.sync.requested
    if(!requested){setReporting(undefined);return}
    return start(Effect.gen(function*(){
      for(;;){
        yield* Effect.sleep(4500)
        const result=yield* Effect.result(readSync().pipe(Effect.timeout(10_000)))
        if(Result.isFailure(result)){
          if(result.failure instanceof ApiError&&result.failure.status===401)signOut()
          continue
        }
        if(result.success.requested!==requested)yield* read()
        else setReporting(result.success)
      }
    }))
  },[summary?.sync.requested,read,signOut])
  function navigate(target:Section,query:Query={},replace=false){
    const url=linkTo(target,query)
    if(replace)history.replaceState(null,'',url)
    else {history.pushState(null,'',url);window.scrollTo(0,0)}
    setLocation(locationState());show(null)
  }
  const report=(error:Error)=>Effect.sync(()=>notify(message(error),'error'))
  const logout=()=>dispatch(Effect.gen(function*(){
    yield* api('auth/logout',{})
    signOut()
    navigate('overview')
  }).pipe(Effect.catch(report)))
  function togglePin(project:Brief){
    return Effect.gen(function*(){
      const pinned=!summary?.pins.some(p=>p.id===project.id)
      yield* api('pin',{id:project.id,pinned})
      yield* read()
      notify(project.name+(pinned?' pinned.':' unpinned.'))
    }).pipe(Effect.catch(report))
  }
  function sync(full=false){
    setBusy(true)
    dispatch(Effect.gen(function*(){
      const latest=yield* read()
      if(!latest)return
      if(!latest.data.sync.connected){navigate('settings');notify('Connect your private GitHub App to refresh these projects.');return}
      yield* api('sync',{full})
      manualSync.current=true
      notify('Refreshing projects from GitHub. You can keep working.')
      const started=yield* read()
      if(!started?.data.sync.requested)manualSync.current=false
    }).pipe(Effect.catch(report),Effect.ensuring(Effect.sync(()=>setBusy(false)))))
  }
  if(state==='signin')return <Lock initialError={loginError} onSuccess={()=>{setLoginError('');locked.current=false;dispatch(read())}}/>
  const retry=<><p className="error">{state}</p><button className="button" onClick={()=>dispatch(read())}>Retry</button></>
  if(!summary)return <main className="center"><div><Brand/>{state!=='loading'&&retry}</div></main>
  const open=(p:Brief,tab?:string)=>navigate('project',{project:p.id,tab})
  const syncing=busy||!!summary.sync.requested
  const progress=reporting?.requested===summary.sync.requested?reporting?.progress:undefined
  const frameParams=page==='overview'&&home?{...params,project:home.query.project,status:home.query.kind,period:home.query.days}:params
  return <Context.Provider value={{page,params:frameParams,data:summary,navigate,open,panel,show,sync,syncing,progress,notify,logout,live,
    inspect:ref=>present({type:'inspect',ref}),refresh:read,togglePin}}>
    <Sidebar/>
    <main className="main" aria-busy={view?.key!==key}>
      {page!=='project'&&<Header/>}
      {state&&view?.key!==key&&retry}
      {!state&&!catalog&&!(page==='overview'&&home)&&<div className="loading" role="status">Loading {sections[page].toLowerCase()}…</div>}
      {page==='overview'&&home&&<Overview view={home}/>}
      {catalog&&page==='project'&&<ProjectPage/>}
      {catalog&&page==='settings'&&<Settings samples={samples}/>}
      {catalog&&page!=='project'&&page!=='settings'&&page!=='overview'&&<Listing key={page} section={page}/>}
    </main>
    {evidence&&panel&&<Details/>}
    <Modals/>
    {notice&&<Toast {...notice} dismiss={()=>setNotice(undefined)}/>}
  </Context.Provider>
}
