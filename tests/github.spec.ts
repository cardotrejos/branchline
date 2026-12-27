import * as Effect from 'effect/Effect'
import {randomBytes} from 'node:crypto'
import {expect,test} from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import {localServer} from './local-server.ts'
import {githubProvider,installation,repo} from './github-provider.ts'
import {run,step} from './runtime.ts'

test('register privately, receive a webhook, show progress and refresh an open page',({page})=>run(Effect.scoped(Effect.gen(function*(){
  const {settings,state,deliver}=yield* githubProvider()
  const code=randomBytes(32).toString('hex')
  const {origin}=yield* localServer(undefined,undefined,{...settings,personal:'button',code})
  const errors:string[]=[]
  page.on('pageerror',error=>errors.push(error.message))
  yield* step(()=>page.goto(origin+'/settings'))
  yield* step(()=>page.getByLabel('One-time owner code').fill(code))
  yield* step(()=>page.getByRole('button',{name:'Continue'}).click())
  yield* step(()=>page.getByLabel('GitHub owner').fill('sample'))
  // Intercept the only outbound browser form. The browser sees a public
  // manifest and a single-use state, never a token or signing material.
  let submitted=false
  yield* step(()=>page.route('https://github.com/**',route=>run(Effect.gen(function*(){
    const url=new URL(route.request().url())
    expect(url.pathname).toBe('/settings/apps/new')
    const data=new URLSearchParams(route.request().postData()!)
    const manifest=JSON.parse(data.get('manifest')!)
    expect(manifest.public).toBe(false)
    expect(manifest.hook_attributes.url).toEqual(origin+'/github/webhook')
    expect(Object.keys(manifest.default_permissions)).not.toContain('contents')
    expect(manifest.default_permissions.issues).toBe('read')
    submitted=true
    const location=manifest.redirect_url+'?code=temporary-code&state='+url.searchParams.get('state')
    yield* step(()=>route.fulfill({contentType:'text/html',body:'<a href="'+location+'">Create private App</a>'}))
  }))))
  yield* step(()=>page.route(origin+'/github/callback**',route=>run(Effect.gen(function*(){
    const result=yield* step(()=>route.fetch({maxRedirects:0}))
    expect(result.status()).toBe(303)
    expect(result.headers().location).toBe('https://github.com/apps/branchline-test/installations/new')
    yield* step(()=>route.fulfill({contentType:'text/html',body:'<a href="/github/installed?installation_id=678">Install App</a>'}))
  }))))
  yield* step(()=>page.getByRole('button',{name:'Connect GitHub'}).click())
  yield* step(()=>page.getByText('Create private App').click())
  yield* step(()=>page.getByText('Install App').click())
  yield* step(()=>expect(page.getByText('Waiting for installation')).toBeVisible())
  expect(submitted).toBe(true)
  state.hold=true
  yield* deliver(origin,'installation',{action:'created',installation})
  const meter=page.getByRole('progressbar',{name:'Current sync stage'})
  yield* step(()=>expect(meter).toHaveAttribute('max','2',{timeout:10000}))
  yield* step(()=>expect(page.locator('.sync')).toBeDisabled())
  state.hold=false
  state.release()
  yield* step(()=>expect(meter).toHaveCount(0))
  yield* step(()=>expect(page.getByRole('button',{name:'Sync now',exact:true})).toBeEnabled())
  yield* step(()=>expect(page.getByText('1 accepted · 0 duplicates')).toBeVisible())
  yield* step(()=>expect(page.getByText('2 owned GitHub projects',{exact:false})).toBeVisible())
  const body={installation,repository:repo(1),check_run:{head_sha:'4'.repeat(40)}}
  const guid=crypto.randomUUID()
  yield* deliver(origin,'check_run',body,guid)
  yield* deliver(origin,'check_run',body,guid)
  yield* step(()=>expect(page.getByText('2 accepted · 1 duplicate',{exact:true})).toBeVisible())
  yield* step(()=>expect(page.getByText(/Check run · .* after receipt/)).toBeVisible())
  yield* step(()=>expect(page.getByText('GitHub projects updated.')).toHaveCount(0))
  const violations=yield* step(()=>new AxeBuilder({page}).include('.project-sync').analyze())
  expect(violations.violations.map(v=>v.id)).toEqual([])
  for(const width of [1440,768,390,320]){
    yield* step(()=>page.setViewportSize({width,height:880}))
    expect(yield* step(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))).toBe(true)
  }
  yield* step(()=>page.setViewportSize({width:1440,height:900}))
  yield* step(()=>page.getByRole('link',{name:'Issues',exact:true}).click())
  yield* step(()=>expect(page.getByText('First issue 1',{exact:true})).toBeVisible())
  state.title='Webhook edit'
  yield* deliver(origin,'issues',{installation,repository:repo(1)})
  yield* step(()=>expect(page.getByText('Webhook edit 1',{exact:true})).toBeVisible())
  yield* step(()=>expect(page.getByText('First issue 2',{exact:true})).toBeVisible())
  expect(errors).toEqual([])
}))))
