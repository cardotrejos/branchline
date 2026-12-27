import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {signInMethods} from '../shared/connection'
import {strict} from '../shared/model'
import {startGithubLogin} from './github-login'
import {browser,start,useSubmission} from './runtime'
import {useEffect,useState} from 'react'
import type {FormEvent} from 'react'
import {startAuthentication} from '@simplewebauthn/browser'
import {Fingerprint, ArrowRight, KeyRound} from 'lucide-react'
import {api} from './api'

export function Brand(){
  return <div className="brand"><img src="/branchline.png" width="48" height="48" alt=""/><span>Branchline</span></div>
}

export function Lock({onSuccess,initialError}:{onSuccess:()=>void;initialError:string}){
  const [error,setError]=useState(initialError)
  const [setup,setSetup]=useState<typeof signInMethods.Type['setup']>()
  const [github,setGithub]=useState<boolean>()
  useEffect(()=>start(Effect.gen(function*(){
    const value=yield* api<unknown>('auth/methods')
    const methods=yield* S.decodeUnknownEffect(signInMethods,strict)(value)
    setSetup(methods.setup)
    setGithub(methods.github)
  }).pipe(Effect.timeout('5 seconds'),Effect.catch(()=>Effect.sync(()=>setGithub(false))))),[])
  const [busy,setBusy]=useState(false)
  const submit=useSubmission(setBusy,setError)
  function signIn(event?:FormEvent<HTMLFormElement>){
    event?.preventDefault()
    const code=event?String(new FormData(event.currentTarget).get('code')??'').trim():undefined
    submit(Effect.gen(function*(){
      if(code!==undefined)yield* api(setup==='ready'?'auth/setup':'auth/login',{code})
      else{
        const optionsJSON=yield* api<Parameters<typeof startAuthentication>[0]['optionsJSON']>('auth/start',{})
        const response=yield* browser(()=>startAuthentication({optionsJSON}))
        yield* api('auth/finish',{response,challenge:optionsJSON.challenge})
      }
      onSuccess()
    }).pipe(Effect.mapError(e=>e.name==='NotAllowedError'?Error('No passkey selected. Try again or use a sign-in code.'):e)))
  }
  const ownerCode=<form onSubmit={signIn}>
      <label htmlFor="code">{setup?'One-time owner code':'One-time code'}</label>
      <div className="field"><KeyRound size={18}/><input id="code" name="code" type="password" autoComplete="one-time-code" required placeholder="Enter sign-in code" /></div>
      <button className="button wide" disabled={busy}>Continue <ArrowRight size={17}/></button>
      <p className="hint">{setup?<>Enter the <code>BRANCHLINE_OWNER_CODE</code> you saved in Cloudflare. Never enter the vault secret. Add a passkey once inside.</>:<>Get a two-minute code with the Branchline installer’s <code>--open --code</code> option.</>}</p>
    </form>
  return <main className="center"><section className="sign-in" aria-labelledby="sign-in-heading">
    <Brand/>
    <h1 id="sign-in-heading">{setup==='ready'&&!github?'Set up your workspace':'Open your workspace'}</h1>
    <p>{github?'Sign in with the workspace owner’s GitHub account or a registered passkey.':
      github===false?'Use a registered passkey or a one-time owner code.':'Checking sign-in options…'}</p>
    {github&&<button className="button primary wide" disabled={busy} onClick={()=>submit(startGithubLogin())}>
      <span className="github-mark" aria-hidden="true"/>Sign in with GitHub</button>}
    <button className={'button wide'+(github?'':' primary')} disabled={busy} onClick={()=>signIn()}>
      <Fingerprint size={20}/>Sign in with a passkey</button>
    {error&&<p className="error" role="alert">{error}</p>}
    {setup==='missing'||setup==='used'?<p className="hint">{setup==='missing'?
      'Set BRANCHLINE_OWNER_CODE and BRANCHLINE_VAULT_SECRET in Cloudflare to two different random strings of 32–128 printable ASCII characters without spaces.':
      'Your setup code has been used. To regain access, replace only BRANCHLINE_OWNER_CODE with a fresh random secret in Cloudflare.'}</p>:
    setup==='ready'?ownerCode:github?<details className="code-recovery"><summary>Use a one-time code</summary>{ownerCode}</details>:
      github===false&&<><div className="divider">or</div>{ownerCode}</>}
  </section></main>
}
