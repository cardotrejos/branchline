import {useCallback,useEffect,useRef} from 'react'
import * as Effect from 'effect/Effect'
import * as Cause from 'effect/Cause'
import * as Exit from 'effect/Exit'

export const browser=<A>(run:(signal:AbortSignal)=>PromiseLike<A>)=>Effect.tryPromise({
  try:run,catch:error=>error instanceof Error?error:Error('Browser operation failed.')
})
export const copy=(value:string)=>browser(()=>navigator.clipboard.writeText(value))
export const after=(ms:number,fn:()=>void)=>Effect.delay(Effect.sync(fn),ms)

// React runs start() at a lifecycle boundary. The returned cleanup interrupts
// the fiber and its fetch signal when a view closes or its input changes.
export function start(task:Effect.Effect<unknown>,done?:()=>void):()=>void{
  return Effect.runCallback(task,{onExit:exit=>{
    done?.()
    if(Exit.isFailure(exit)&&!Cause.hasInterruptsOnly(exit.cause))console.error('Unexpected dashboard failure.')
  }})
}

// User events can start overlapping work. Keep them scoped to their component.
export function useAction(){
  const actions=useRef(new Set<()=>void>())
  useEffect(()=>{
    const pending=actions.current
    return ()=>{for(const interrupt of pending)interrupt();pending.clear()}
  },[])
  return useCallback((task:Effect.Effect<unknown>)=>{
    const pending=actions.current
    let completed=false
    let cancel:(()=>void)|undefined
    cancel=start(task,()=>{
      completed=true
      if(cancel)pending.delete(cancel)
    })
    if(!completed)pending.add(cancel)
  },[])
}

export function useSubmission(setBusy:(value:boolean)=>void,setError:(message:string)=>void){
  const dispatch=useAction()
  return (program:Effect.Effect<unknown,Error>)=>{
    setBusy(true)
    setError('')
    dispatch(program.pipe(
      Effect.catch(error=>Effect.sync(()=>setError(error.message))),
      Effect.ensuring(Effect.sync(()=>setBusy(false)))))
  }
}

const themeKey='branchline.theme'
export const readPreference=()=>Effect.runSync(Effect.try(()=>localStorage.getItem(themeKey)||'light').pipe(
  Effect.orElseSucceed(()=>'light')))
export const savePreference=(value:string)=>Effect.try(()=>localStorage.setItem(themeKey,value))
