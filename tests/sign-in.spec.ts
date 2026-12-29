import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {join} from 'node:path'
import {test} from '@e2e-dev/web'
import {expect} from 'e2e'
import {audit,captureImage} from './web.ts'
import {appRegistration} from '../shared/connection.ts'
import {strict} from '../shared/model.ts'
import {localServer} from './local-server.ts'
import {githubProvider,installation,owner} from './github-provider.ts'
import {run,step} from './runtime.ts'

test('sign in with the GitHub owner and resume the exact private workflow attempt',({screen,context})=>run(Effect.scoped(Effect.gen(function*(){
  const {settings,deliver,authorize,state,calls,privateFields}=yield* githubProvider()
  const {origin,login,request,admin}=yield* localServer(undefined,undefined,settings)
  const errors:string[]=[]
  screen.errors.subscribe(error=>errors.push(error.message))
  screen.logs.subscribe(message=>{
    // The lock screen is reached through the private view's initial 401.
    if(['error','warning'].includes(message.level)&&!message.text.includes('401 (Unauthorized)'))errors.push(message.text)
  })
  yield* login()
  const sync=yield* request('github/register',{owner:'sample'})
  const initial=yield* S.decodeUnknownEffect(appRegistration,strict)(yield* step(()=>sync.json()))
  const callback=origin+'/github/callback?code=temporary-code&state='+initial.state
  const response=yield* step(signal=>fetch(callback,{signal,redirect:'manual',headers:{Cookie:sync.headers.get('set-cookie')!.split(';')[0]}}))
  expect(response.status).toBe(303)
  yield* deliver(origin,'installation',{installation,action:'created'})
  const ticket=yield* admin<{code:string}>(origin,'/admin/ticket')
  yield* step(()=>screen.navigate(origin+'/settings'))
  yield* step(()=>screen.getByLabel('One-time code',{exact:false}).fill(ticket.code))
  yield* step(()=>screen.getByRole('button',{name:'Continue',exact:false}).tap())
  yield* step(()=>expect(screen.getByText(/2 owned GitHub projects/)).toBeVisible())

  // Real top-level redirects with a simulated GitHub screen. This exercises
  // the browser's cross-site cookie handling without using a live account.
  let deny=false
  yield* step(()=>context.route('https://github.com/**',route=>run(Effect.gen(function*(){
    const request=route.request
    const target=new URL(request.url)
    expect(request.headers.referer).toBeUndefined()
    privateFields([request.url,request.postData])
    if(target.pathname==='/settings/apps/new'){
      const manifest=JSON.parse(new URLSearchParams(request.postData!).get('manifest')!)
      expect(manifest.default_permissions).toEqual({})
      expect(manifest.callback_urls).toEqual([origin+'/github/sign-in/callback'])
      const next=manifest.redirect_url+'?code=login-setup-code&state='+target.searchParams.get('state')
      return yield* step(()=>route.fulfill({contentType:'text/html',body:'<a href="'+next+'">Create identity App</a>'}))
    }
    const next=authorize(target.href,origin,deny)
    yield* step(()=>route.fulfill({contentType:'text/html',body:'<a href="'+next+'">Return to Branchline</a>'}))
  }))))
  yield* step(()=>screen.getByRole('button',{name:'Enable GitHub sign-in',exact:false}).tap())
  yield* step(()=>screen.getByText('Create identity App',{exact:false}).tap())
  yield* step(()=>expect(screen.getByRole('button',{name:'Verify GitHub sign-in',exact:false})).toBeVisible())
  yield* step(()=>screen.getByRole('button',{name:'Verify GitHub sign-in',exact:false}).tap())
  yield* step(()=>screen.getByText('Return to Branchline',{exact:false}).tap())
  yield* step(()=>expect(screen.getByText(/Only @sample can sign in. Last sign-in/)).toBeVisible())
  yield* step(()=>screen.getByRole('button',{name:'Sign out',exact:true}).tap())
  const github=screen.getByRole('button',{name:'Sign in with GitHub',exact:false})
  yield* step(()=>expect(github).toBeVisible())

  yield* step(()=>context.clearCookies())
  const link=origin+'/runs?project=gh-1#run/gh-1/run-31/1'
  yield* step(()=>screen.navigate(link))
  yield* step(()=>expect(screen).toHaveTitle('Sign in · Branchline'))
  yield* step(()=>expect(github).toBeVisible())
  yield* step(()=>expect(screen.getByRole('dialog')).toHaveCount(0))
  yield* step(()=>expect(screen.locator('body')).not.toContainText(/sample|service-1|Smoke 31/))
  yield* step(()=>expect(screen.locator('vite-error-overlay')).toHaveCount(0))
  yield* step(()=>screen.mouse.move(0,0))
  const qa=process.env.BRANCHLINE_QA_DIR
  for(const [width,height] of [[1280,800],[390,844],[320,640]]){
    yield* step(()=>context.setViewport({width,height}))
    expect(yield* step(()=>screen.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))).toBe(true)
    if(qa&&width!==320)yield* captureImage(screen,join(qa,'signin-'+width+'.png'))
  }
  const violations=yield* audit(screen)
  expect(violations.violations.map(v=>v.id)).toEqual([])
  yield* step(()=>screen.getByText('Use a one-time code',{exact:false}).tap())
  yield* step(()=>expect(screen.getByLabel('One-time code',{exact:false})).toBeVisible())
  yield* step(()=>expect(screen.getByRole('button',{name:'Sign in with a passkey',exact:false})).toBeVisible())
  yield* step(()=>screen.getByText('Use a one-time code',{exact:false}).tap())
  const attempt=()=>Effect.gen(function*(){
    yield* step(()=>github.tap())
    yield* step(()=>screen.getByRole('link',{name:'Return to Branchline',exact:false}).tap())
    yield* step(()=>expect(screen).toHaveURL(link))
  })
  deny=true
  yield* attempt()
  yield* step(()=>expect(screen.getByRole('alert')).toContainText('canceled'))
  deny=false
  state.viewer.id=999
  yield* attempt()
  yield* step(()=>expect(screen.getByRole('alert')).toContainText('cannot open'))
  yield* step(()=>expect(screen.getByRole('dialog')).toHaveCount(0))
  state.viewer={...owner}
  yield* attempt()
  yield* step(()=>expect(screen.getByRole('dialog')).toContainText('Type check'))
  yield* step(()=>expect(screen).toHaveTitle('CI/CD · Branchline'))
  yield* step(()=>screen.reload())
  yield* step(()=>expect(screen.getByRole('dialog')).toContainText('Type check'))
  expect(calls.identities).toBe(3)
  expect(errors).toEqual([])
}))))
