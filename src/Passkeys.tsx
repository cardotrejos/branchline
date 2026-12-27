import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {useCallback,useEffect,useState} from 'react'
import type {FormEvent} from 'react'
import {startAuthentication,startRegistration} from '@simplewebauthn/browser'
import {ArrowUpRight,Fingerprint,LogOut} from 'lucide-react'
import {passkeyAccess,sessionsEnded,type PasskeyAccess} from '../shared/connection'
import {strict} from '../shared/model'
import {api,ApiError} from './api'
import {startGithubLogin} from './github-login'
import {browser,start,useSubmission} from './runtime'
import {Dialog} from './ui'
import {dateText,useCatalog} from './workspace'

type Passkey=PasskeyAccess['passkeys'][number]
type Task={kind:'add'}|{kind:'remove';passkey:Passkey}
const readAccess=Effect.fn('passkeys.read')(function*(){
  return yield* S.decodeUnknownEffect(passkeyAccess,strict)(yield* api<unknown>('passkeys')).pipe(
    Effect.mapError(()=>Error('Could not load your passkeys. Reload this page to retry.')))
})
const canceled=(message:string)=>Effect.mapError((e:Error)=>e.name==='NotAllowedError'?Error(message):e)

function Verify({access,submit,busy,done}:{access:PasskeyAccess;submit:ReturnType<typeof useSubmission>;busy:boolean;done:Effect.Effect<unknown,Error>}){
  const button=access.setup!==undefined
  const passkey=()=>submit(Effect.gen(function*(){
    const optionsJSON=yield* api<Parameters<typeof startAuthentication>[0]['optionsJSON']>('auth/verify/start',{})
    const response=yield* browser(()=>startAuthentication({optionsJSON}))
    yield* api('auth/verify',{response,challenge:optionsJSON.challenge})
    yield* done
  }).pipe(canceled('No passkey selected. Try again or verify another way.')))
  function code(event:FormEvent<HTMLFormElement>){
    event.preventDefault()
    const value=String(new FormData(event.currentTarget).get('code')??'').trim()
    submit(api('auth/verify',{code:value}).pipe(Effect.andThen(done)))
  }
  return <>
    <p className="body-note">Verify it’s you to change passkeys. This lasts 10 minutes.</p>
    <div className="verify-options">
      {access.passkeys.length>0&&<button className="button primary" disabled={busy} data-focus onClick={passkey}><Fingerprint size={18}/>Verify with a passkey</button>}
      {access.github&&<button className="button" disabled={busy} onClick={()=>submit(startGithubLogin('/settings#workspace-access'))}>
        <span className="github-mark" aria-hidden="true"/>Verify with GitHub <ArrowUpRight size={16}/></button>}
    </div>
    <form className="form" onSubmit={code}>
      <label htmlFor="verify-code">{button?'New owner code':'One-time code'}</label>
      <input id="verify-code" name="code" type="password" autoComplete="one-time-code" required/>
      <p className="hint">{button?<>Replace <code>BRANCHLINE_OWNER_CODE</code> with a fresh random secret in Cloudflare, then enter it here. Each code works once.</>:
        <>Get a two-minute code with the Branchline installer’s <code>--open --code</code> option.</>}</p>
      <div className="inline-actions"><button className="button" disabled={busy}>Verify with a code</button></div>
    </form>
  </>
}

export function Passkeys(){
  const {data,notify,refresh,logout}=useCatalog()
  const [access,setAccess]=useState<PasskeyAccess>()
  const [task,setTask]=useState<Task>()
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const submit=useSubmission(setBusy,setError)
  const reload=useCallback(()=>readAccess().pipe(Effect.tap(value=>Effect.sync(()=>setAccess(value)))),[])
  useEffect(()=>start(reload().pipe(Effect.catch(e=>Effect.sync(()=>setError(e.message))))),[data,reload])
  const open=(next:Task)=>{setError('');setTask(next)}
  // Verification can lapse while this page is open. Ask again instead of failing.
  const guarded=(next:Task,change:Effect.Effect<unknown,Error>,message:string)=>submit(Effect.gen(function*(){
    yield* change
    setTask(undefined)
    notify(message)
    yield* refresh()
    yield* reload()
  }).pipe(Effect.catch(e=>e instanceof ApiError&&e.status===403?
    reload().pipe(Effect.andThen(Effect.sync(()=>setTask(next)))):Effect.fail(e))))
  const add=()=>guarded({kind:'add'},Effect.gen(function*(){
    const optionsJSON=yield* api<Parameters<typeof startRegistration>[0]['optionsJSON']>('auth/register',{})
    const response=yield* browser(()=>startRegistration({optionsJSON}))
    yield* api('auth/confirm',{response,challenge:optionsJSON.challenge})
  }).pipe(canceled('Passkey setup canceled.')),'Passkey registered for this workspace.')
  const remove=(passkey:Passkey)=>guarded({kind:'remove',passkey},api('auth/remove',{id:passkey.id}),'Passkey removed.')
  const revoke=()=>submit(Effect.gen(function*(){
    const {ended}=yield* S.decodeUnknownEffect(sessionsEnded,strict)(yield* api<unknown>('auth/revoke',{})).pipe(
      Effect.mapError(e=>e instanceof ApiError?e:Error('Could not confirm the sign-out. Try again.')))
    notify(ended?'Signed out '+ended+' other '+(ended===1?'session.':'sessions.'):'No other sessions were signed in.')
    yield* reload()
  }))
  const registered=access?.passkeys.length??data.passkeys
  const others=access?.otherSessions??0
  return <>
    <h3 id="passkeys-heading" className="access-heading">Passkeys</h3>
    <p>{registered} registered {registered===1?'passkey':'passkeys'}. Keep a passkey as a backup if you lose access to GitHub.</p>
    {!!access?.passkeys.length&&<ul className="passkeys" aria-labelledby="passkeys-heading">{access.passkeys.map(p=><li key={p.id}>
      <Fingerprint size={19} aria-hidden="true"/>
      <span><b>Added {dateText(p.created)}</b><small>{p.lastUsed?'Last used '+dateText(p.lastUsed):'No recorded use'}</small></span>
      <button className="button" disabled={busy||!access.removable} aria-label={'Remove passkey added '+dateText(p.created)}
        aria-describedby={access.removable?undefined:'last-passkey'} onClick={()=>open({kind:'remove',passkey:p})}>Remove</button>
    </li>)}</ul>}
    {access&&access.passkeys.length>0&&!access.removable&&<p id="last-passkey">This is your only passkey. Add another one or verify GitHub sign-in before removing it.</p>}
    <div className="sync-actions">
      <button className="button" disabled={busy||!access} onClick={()=>access?.verified?add():open({kind:'add'})}><Fingerprint size={18}/>Add a passkey</button>
    </div>
    <h3 className="access-heading">Sessions</h3>
    <p>{!access?'Checking sessions…':others?'This session and '+others+' other '+(others===1?'session are':'sessions are')+' signed in.':'Only this session is signed in.'} A sign-in lasts seven days. Sign out other sessions if you lose a device.</p>
    <div className="sync-actions">
      <button className="button" disabled={busy||!access} onClick={revoke}>Sign out other sessions</button>
      <button className="button" onClick={()=>void logout()}><LogOut size={16}/>Sign out</button>
    </div>
    {error&&!task&&<p role="alert" className="error">{error}</p>}
    {task&&access&&<Dialog kind="modal" title={!access.verified?'Verify it’s you':task.kind==='add'?'Add a passkey':'Remove passkey'} close={()=>{if(!busy)setTask(undefined)}}>
      <div className="dialog-scroll">
        {!access.verified?<Verify access={access} submit={submit} busy={busy} done={reload()}/>:task.kind==='add'?<>
          <p className="body-note">Save a passkey on this device or in your password manager.</p>
          <div className="inline-actions"><button className="button primary" disabled={busy} onClick={add}><Fingerprint size={18}/>Add a passkey</button></div>
        </>:<>
          <p className="body-note">The passkey added {dateText(task.passkey.created)} will stop opening this workspace. Sessions it already started stay signed in until you sign them out.</p>
          <div className="inline-actions"><button className="button" disabled={busy} data-focus onClick={()=>setTask(undefined)}>Cancel</button>
            <button className="button primary" disabled={busy} onClick={()=>remove(task.passkey)}>Remove passkey</button></div>
        </>}
        {error&&<p role="alert" className="error">{error}</p>}
      </div>
    </Dialog>}
  </>
}
