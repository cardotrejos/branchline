import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {appRegistration,githubAuthorization} from '../shared/connection'
import {strict} from '../shared/model'
import {api} from './api'

export const registerGithubApp=Effect.fn('github.registration')(function*(kind:'sync'|'login'|'ci',owner?:string){
  const raw=yield* (kind==='ci'?api<unknown>('ci',{kind:'register',projectId:owner}):api<unknown>(kind==='sync'?'github/register':'github/sign-in/register',owner?{owner}:{}))
  const result=yield* S.decodeUnknownEffect(appRegistration,strict)(raw).pipe(
    Effect.mapError(()=>Error('GitHub registration could not start.')))
  const form=document.createElement('form')
  form.method='post'
  form.action='https://github.com/settings/apps/new?state='+encodeURIComponent(result.state)
  const field=document.createElement('input')
  field.type='hidden'
  field.name='manifest'
  field.value=result.manifest
  form.appendChild(field)
  document.body.appendChild(form)
  form.submit()
  form.remove()
})

export const startGithubLogin=Effect.fn('github.signIn')(function*(next=location.pathname+location.search+location.hash){
  const raw=yield* api<unknown>('auth/github',{next})
  const result=yield* S.decodeUnknownEffect(githubAuthorization,strict)(raw).pipe(
    Effect.mapError(()=>Error('Could not open GitHub. Please try again.')))
  location.assign(result.authorize)
})

// Only feedback codes cross the redirect. Never render provider-supplied text
// or let a failure turn into a permanent part of a copied private link.
export function takeSignInError(){
  const url=new URL(location.href)
  const failure=url.searchParams.get('signInError')
  if(!failure)return ''
  url.searchParams.delete('signInError')
  history.replaceState(null,'',url)
  switch(failure){
    case 'owner':return 'This GitHub account cannot open the workspace. Switch to the owner’s account on GitHub and try again.'
    case 'expired':return 'This sign-in link expired or was already used. Start again in this browser.'
    case 'denied':return 'GitHub sign-in was canceled. You can try again.'
    case 'provider':return 'GitHub couldn’t verify your account. Try again or use another sign-in method.'
    default:return ''
  }
}
