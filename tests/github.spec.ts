import * as Effect from 'effect/Effect'
import {randomBytes} from 'node:crypto'
import {test} from '@e2e-dev/web'
import {expect} from 'e2e'
import {audit} from './web.ts'
import {localServer} from './local-server.ts'
import {githubProvider,installation,repo} from './github-provider.ts'
import {run,step} from './runtime.ts'

test('register privately, receive a webhook, show progress and refresh an open page',({screen,context})=>run(Effect.scoped(Effect.gen(function*(){
  const {settings,state,deliver}=yield* githubProvider()
  const code=randomBytes(32).toString('hex')
  const {origin}=yield* localServer(undefined,undefined,{...settings,personal:'button',code})
  const errors:string[]=[]
  screen.errors.subscribe(error=>errors.push(error.message))
  yield* step(()=>screen.navigate(origin+'/settings'))
  yield* step(()=>screen.getByLabel('One-time owner code',{exact:false}).fill(code))
  yield* step(()=>screen.getByRole('button',{name:'Continue',exact:false}).tap())
  yield* step(()=>screen.getByLabel('GitHub owner',{exact:false}).fill('sample'))
  // Intercept the only outbound browser form. The browser sees a public
  // manifest and a single-use state, never a token or signing material.
  let submitted=false
  yield* step(()=>context.route('https://github.com/**',route=>run(Effect.gen(function*(){
    const url=new URL(route.request.url)
    expect(url.pathname).toBe('/settings/apps/new')
    const data=new URLSearchParams(route.request.postData!)
    const manifest=JSON.parse(data.get('manifest')!)
    expect(manifest.public).toBe(false)
    expect(manifest.hook_attributes.url).toEqual(origin+'/github/webhook')
    expect(Object.keys(manifest.default_permissions)).not.toContain('contents')
    expect(manifest.default_permissions.issues).toBe('read')
    submitted=true
    const location=manifest.redirect_url+'?code=temporary-code&state='+url.searchParams.get('state')
    yield* step(()=>route.fulfill({contentType:'text/html',body:'<a href="'+location+'">Create private App</a>'}))
  }))))
  yield* step(()=>context.route(origin+'/github/callback**',route=>run(Effect.gen(function*(){
    const result=yield* step(()=>route.fetch())
    expect(result.status).toBe(303)
    expect(result.headers.location).toBe('https://github.com/apps/branchline-test/installations/new')
    yield* step(()=>route.fulfill({contentType:'text/html',body:'<a href="/github/installed?installation_id=678">Install App</a>'}))
  }))))
  yield* step(()=>screen.getByRole('button',{name:'Connect GitHub',exact:false}).tap())
  yield* step(()=>screen.getByText('Create private App',{exact:false}).tap())
  yield* step(()=>screen.getByText('Install App',{exact:false}).tap())
  yield* step(()=>expect(screen.getByText('Waiting for installation',{exact:false})).toBeVisible())
  expect(submitted).toBe(true)
  // Installation events must arrive on the newly opened settings page.
  yield* step(()=>expect(screen.locator('.sync')).toHaveAttribute('title',/Live dashboard/))
  state.hold=true
  yield* deliver(origin,'installation',{action:'created',installation})
  const meter=screen.getByRole('progressbar',{name:'Current sync stage',exact:false})
  yield* step(()=>expect(meter).toHaveAttribute('max','2',{timeout:10000}))
  yield* step(()=>expect(screen.locator('.sync')).toBeDisabled())
  state.hold=false
  state.release()
  yield* step(()=>expect(meter).toHaveCount(0))
  yield* step(()=>expect(screen.getByRole('button',{name:'Sync now',exact:true})).toBeEnabled())
  yield* step(()=>expect(screen.getByText('1 accepted · 0 duplicates',{exact:false})).toBeVisible())
  yield* step(()=>expect(screen.getByText('2 owned GitHub projects',{exact:false})).toBeVisible())
  const body={installation,repository:repo(1),check_run:{head_sha:'4'.repeat(40)}}
  const guid=crypto.randomUUID()
  yield* deliver(origin,'check_run',body,guid)
  yield* deliver(origin,'check_run',body,guid)
  yield* step(()=>expect(screen.getByText('2 accepted · 1 duplicate',{exact:true})).toBeVisible())
  yield* step(()=>expect(screen.getByText(/Check run · .* after receipt/)).toBeVisible())
  yield* step(()=>expect(screen.getByText('GitHub projects updated.',{exact:false})).toHaveCount(0))
  const violations=yield* audit(screen,'.project-sync')
  expect(violations.violations.map(v=>v.id)).toEqual([])
  for(const width of [1440,768,390,320]){
    yield* step(()=>context.setViewport({width,height:880}))
    expect(yield* step(()=>screen.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))).toBe(true)
  }
  yield* step(()=>context.setViewport({width:1440,height:900}))
  yield* step(()=>screen.getByRole('link',{name:'Issues',exact:true}).tap())
  yield* step(()=>expect(screen.getByText('First issue 1',{exact:true})).toBeVisible())
  state.title='Webhook edit'
  yield* deliver(origin,'issues',{installation,repository:repo(1)})
  yield* step(()=>expect(screen.getByText('Webhook edit 1',{exact:true})).toBeVisible())
  yield* step(()=>expect(screen.getByText('First issue 2',{exact:true})).toBeVisible())
  expect(errors).toEqual([])
}))))
