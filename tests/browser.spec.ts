import * as Effect from 'effect/Effect'
import * as Scope from 'effect/Scope'
import * as Exit from 'effect/Exit'
import {join} from 'node:path'
import {run,step} from './runtime.ts'
import {test,expect} from '@playwright/test'
import type {Page,WebSocketRoute} from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import {localServer,testDigest} from './local-server.ts'
import {checkGithub,decodeSnapshot,emptySnapshot} from '../shared/model.ts'
import {workflows} from '../shared/engine.ts'
import type {Snapshot,Run,Project} from '../shared/model.ts'

const lifetime=Scope.makeUnsafe()
let service:Effect.Success<ReturnType<typeof localServer>>
const errors:string[]=[]
function fixture():Snapshot{
  const data=emptySnapshot('studio')
  const now=data.syncedAt
  const project:Project={owner:'studio',id:'gh-1',source:'github',name:'mobile',language:'Swift',branch:'main',private:true,
    archived:false,fork:false,updatedAt:now,head:'a'.repeat(40)}
  const run:Run={projectId:project.id,id:'run-12',number:12,name:'Build',title:'Release build',branch:'main',sha:'a'.repeat(40),
    source:'github',state:'failed',attempt:1,duration:212,startedAt:now,updatedAt:now,event:'push',
    jobs:[{name:'Package',state:'failed',duration:102,steps:[
      {name:'Run actions/checkout@'+'a'.repeat(40),state:'passed',duration:1},
      {name:'Archive',duration:76,state:'failed'}]}]}
  data.projects.push(project,{...project,name:'a-long-project-name-for-list-wrapping-and-mobile-layouts',id:'gh-2'})
  data.runs.push(run)
  for(let i=0;i<33;i++){
    data.runs.push({...run,id:'run-'+(i+100),number:i+100,projectId:'gh-2',state:'passed',jobs:[],name:'Run tests'})
  }
  const work={projectId:project.id,title:'Fix tooltip spacing',number:7,author:'studio',createdAt:now,updatedAt:now,labels:[],comments:3}
  data.pulls.push({...work,id:'pr-7',base:'main',branch:'topic/spacing',baseSha:'a'.repeat(40),
    prior:{base:'main',branch:'topic/spacing',head:'c'.repeat(40),baseSha:'d'.repeat(40)},head:'b'.repeat(40),checks:'failed',failedChecks:['Check formatting'],draft:false,review:'none',conflicted:false,files:1,additions:2,deletions:1})
  data.issues.push({...work,id:'issue-9',number:9,title:'Update the docs'})
  data.deployments.push({id:'dep-1',projectId:'gh-2',environment:'Production',state:'failed',branch:'main',sha:'a'.repeat(40),createdAt:now,updatedAt:now,actor:'studio'})
  // Use the same schema order as the metadata reader before staged publication.
  return checkGithub(decodeSnapshot(data))
}

test.beforeAll(()=>run(Effect.gen(function*(){
  service=yield* localServer().pipe(Scope.provide(lifetime))
  yield* service.admin(service.origin,'/admin/import',fixture())
})))
test.afterAll(()=>run(Scope.close(lifetime,Exit.void)))
test.beforeEach(({page})=>run(Effect.gen(function*(){
  errors.length=0
  page.on('pageerror',error=>errors.push(error.message))
  const ticket=yield* service.admin<{code:string}>(service.origin,'/admin/ticket')
  yield* step(()=>page.goto(service.origin))
  yield* step(()=>page.getByLabel('One-time code').fill(ticket.code))
  yield* step(()=>page.getByRole('button',{name:'Continue'}).click())
  yield* step(()=>expect(page.getByRole('heading',{name:'Overview'})).toBeVisible())
})))
test.afterEach(()=>{expect(errors).toEqual([])})

const fit=Effect.fn('browser.fit')(function*(page:Page){
  yield* step(()=>page.evaluate(()=>document.fonts.ready))
  const result=yield* step(()=>page.evaluate(()=>({
    excess:document.documentElement.scrollWidth-innerWidth,
    names:[...document.querySelectorAll('body *')].filter(e=>e.getBoundingClientRect().right>innerWidth+1).map(e=>e.getAttribute('class')).slice(0,10)
  })))
  expect(result.excess,'Viewport '+page.viewportSize()?.width+' overflow at '+result.names.join(' ')).toBeLessThanOrEqual(1)
})
test('queue scope and counts, dates, failed step, dismiss and return focus',({page})=>run(Effect.gen(function*(){
  yield* step(()=>expect(page.locator('.queue-row')).toHaveCount(3))
  yield* step(()=>page.getByLabel('Filter by project').selectOption('gh-1'))
  yield* step(()=>expect(page.locator('.queue-row')).toHaveCount(2))
  yield* step(()=>expect(page.locator('.metrics')).toContainText('0.0%'))
  yield* step(()=>page.getByRole('button',{name:/^Failed CI/}).click())
  const row=page.locator('.queue-row')
  yield* step(()=>expect(row).toHaveCount(1))
  yield* step(()=>row.focus())
  yield* step(()=>page.keyboard.press('Enter'))
  yield* step(()=>expect(page.locator('.step.failed')).toContainText('Archive'))
  const commit=page.getByRole('button',{name:/action revision/})
  yield* step(()=>expect(commit).toHaveText('a'.repeat(8)))
  yield* step(()=>expect(commit).toHaveAccessibleName(/^a{8} · Show full/))
  yield* step(()=>commit.click())
  yield* step(()=>expect(commit).toHaveText('a'.repeat(40)))
  yield* step(()=>expect(commit).toHaveAccessibleName(/^a{40} · Shorten/))
  const checks=yield* step(()=>new AxeBuilder({page}).withRules(['label-content-name-mismatch']).analyze())
  expect(checks.violations.map(v=>v.id)).toEqual([])
  yield* step(()=>commit.click())
  yield* step(()=>page.getByRole('button',{name:/Package/}).click())
  yield* step(()=>expect(page.locator('.step.failed')).toHaveCount(0))
  yield* step(()=>page.keyboard.press('Escape'))
  yield* step(()=>expect(row).toBeFocused())
  yield* step(()=>page.getByLabel('Activity period').selectOption('7'))
  yield* step(()=>expect(page.locator('.column')).toHaveCount(7))
  yield* step(()=>page.locator('.column').last().click())
  yield* step(()=>expect(page.locator('.result-count')).toContainText('1 run'))
  yield* step(()=>page.goBack())
  yield* step(()=>expect(page.getByLabel('Activity period')).toHaveValue('7'))
  yield* step(()=>expect(page.getByLabel('Filter by project')).toHaveValue('gh-1'))
})))
test('an exact private link survives a fresh sign-in and never falls through to a different attempt',({page,context})=>run(Effect.gen(function*(){
  const path='/#run/gh-1/run-12/1'
  yield* step(()=>page.getByLabel('Filter by project').selectOption('gh-1'))
  yield* step(()=>page.locator('.queue-row').filter({hasText:'Build'}).first().click())
  const copy=page.getByRole('button',{name:'Copy private link'})
  yield* step(()=>expect(copy).toBeVisible())
  expect(new URL(page.url()).hash).toBe(path.slice(1))
  yield* step(()=>context.grantPermissions(['clipboard-read','clipboard-write'],{origin:service.origin}))
  yield* step(()=>copy.click())
  yield* step(()=>expect(page.getByRole('button',{name:'Copied',exact:true})).toBeVisible())
  expect(yield* step(()=>page.evaluate(()=>navigator.clipboard.readText()))).toBe(service.origin+path)
  yield* step(()=>page.keyboard.press('Escape'))
  expect(new URL(page.url()).hash).toBe('')
  yield* step(()=>context.clearCookies())
  yield* step(()=>page.goto(service.origin+path))
  yield* step(()=>expect(page.getByLabel('One-time code')).toBeVisible())
  yield* step(()=>expect(page.locator('.step.failed')).toHaveCount(0))
  const ticket=yield* service.admin<{code:string}>(service.origin,'/admin/ticket')
  yield* step(()=>page.getByLabel('One-time code').fill(ticket.code))
  yield* step(()=>page.getByRole('button',{name:'Continue'}).click())
  yield* step(()=>expect(page.locator('.step.failed')).toContainText('Archive'))
  yield* step(()=>page.reload())
  yield* step(()=>expect(page.locator('.step.failed')).toContainText('Archive'))
  yield* step(()=>page.goto(service.origin+'/#run/gh-1/run-12/2'))
  yield* step(()=>expect(page.getByText(/no longer in the current snapshot/)).toBeVisible())
  yield* step(()=>expect(page.getByRole('dialog')).toHaveCount(0))
  expect(new URL(page.url()).hash).toBe('')
})))
test('global keyboard search, project and detail routes',({page})=>run(Effect.gen(function*(){
  yield* step(()=>page.keyboard.press('Control+k'))
  const box=page.getByRole('combobox',{name:/Search projects/})
  yield* step(()=>box.fill('#7'))
  yield* step(()=>page.keyboard.press('Enter'))
  yield* step(()=>expect(page.getByRole('dialog')).toContainText('Fix tooltip spacing'))
  yield* step(()=>expect(page.locator('.failure-note li')).toHaveText('Check formatting'))
  yield* step(()=>expect(page.getByRole('region',{name:'Merge and deployment'})).toContainText('Refs changed'))
  yield* step(()=>expect(page.getByText('Previous base')).toBeVisible())
  yield* step(()=>expect(page.getByText('Previous head')).toBeVisible())
  yield* step(()=>expect(page.getByRole('link',{name:'See checks on GitHub'})).toHaveAttribute('href','https://github.com/studio/mobile/pull/7/checks'))
  yield* step(()=>page.getByRole('button',{name:'mobile',exact:true}).click())
  yield* step(()=>expect(page.locator('h1')).toHaveText('mobile'))
  let switched=false
  yield* step(()=>page.route('**/api/catalog?*tab=issues*',route=>run(Effect.gen(function*(){
    const response=yield* step(()=>route.fetch())
    if(!switched){
      // Observe the DOM before the catalog response. The previous run must
      // already be unavailable even when the next tab has not arrived.
      switched=(yield* step(()=>page.getByText('Loading issues…').isVisible()))&&
        (yield* step(()=>page.locator('.listing.entry').count()))===0
    }
    yield* step(()=>route.fulfill({response}))
  }))))
  yield* step(()=>page.getByRole('button',{name:/Issues 1/}).click())
  yield* step(()=>page.locator('.listing.entry').first().click())
  yield* step(()=>expect(page.getByRole('dialog')).toContainText('Update the docs'))
  expect(switched).toBe(true)
  yield* step(()=>page.keyboard.press('Escape'))
  yield* step(()=>page.getByRole('link',{name:'Deployments',exact:true}).click())
  yield* step(()=>page.locator('.listing.entry').first().click())
  yield* step(()=>expect(page.getByRole('dialog')).toContainText('Production'))
  yield* step(()=>page.keyboard.press('Escape'))
  yield* step(()=>page.getByRole('link',{name:'CI/CD',exact:true}).click())
  yield* step(()=>page.getByRole('button',{name:'Next'}).click())
  yield* step(()=>expect(page.locator('.pagination')).toContainText('26–34'))
  yield* step(()=>page.getByRole('combobox',{name:'Status'}).selectOption('failed'))
  yield* step(()=>expect(page.locator('.listing.entry')).toHaveCount(1))
  yield* step(()=>page.locator('.field input').fill('no-such-workflow'))
  yield* step(()=>page.getByRole('button',{name:'Clear filters'}).click())
  yield* step(()=>expect(page.locator('.listing.entry')).toHaveCount(25))
})))
test('create a private repository and have an issue discussion',({page})=>run(Effect.gen(function*(){
  yield* step(()=>page.getByRole('button',{name:'Add project'}).click())
  yield* step(()=>page.getByLabel('Project name').fill(service.slug))
  yield* step(()=>page.getByRole('button',{name:'Create repository'}).click())
  yield* step(()=>expect(page.getByRole('heading',{name:'Your repository is empty'})).toBeVisible())
  yield* step(()=>page.getByRole('button',{name:/Issues 0/}).click())
  yield* step(()=>page.getByRole('button',{name:'New issue'}).click())
  yield* step(()=>page.getByLabel('Title',{exact:true}).fill('New test issue'))
  yield* step(()=>page.getByRole('button',{name:'Create issue'}).click())
  yield* step(()=>page.getByLabel('Add a comment').fill('First comment'))
  yield* step(()=>page.getByRole('button',{name:'Comment',exact:true}).click())
  yield* step(()=>expect(page.getByRole('dialog')).toContainText('First comment'))
  yield* step(()=>page.getByRole('button',{name:'Close issue'}).click())
  yield* step(()=>page.getByRole('button',{name:'Reopen issue'}).click())
  yield* step(()=>expect(page.getByRole('dialog')).toContainText('Close issue'))
  yield* step(()=>page.keyboard.press('Escape'))
  yield* step(()=>page.getByRole('button',{name:'Pin '+service.slug}).click())
  yield* step(()=>expect(page.getByRole('navigation',{name:'Pinned projects'})).toContainText(service.slug))
  yield* step(()=>page.reload())
  yield* step(()=>expect(page.getByRole('navigation',{name:'Pinned projects'})).toContainText(service.slug))
})))
test('phone navigation, day chooser, appearance and sign out',({page})=>run(Effect.gen(function*(){
  yield* step(()=>page.setViewportSize({width:390,height:844}))
  yield* step(()=>page.getByLabel('Open runs by day').selectOption({index:1}))
  yield* step(()=>expect(page.getByRole('heading',{name:'CI/CD'})).toBeVisible())
  yield* step(()=>page.getByRole('button',{name:'Open navigation'}).click())
  yield* step(()=>page.getByRole('button',{name:'Settings'}).click())
  yield* step(()=>page.getByText('Connection and performance').click())
  yield* step(()=>expect(page.locator('.performance')).toContainText('Response times in this tab'))
  yield* step(()=>expect(page.locator('.performance')).toContainText('median'))
  yield* fit(page)
  yield* step(()=>page.getByRole('button',{name:'Dark',exact:true}).click())
  yield* step(()=>page.reload())
  yield* step(()=>expect(page.locator('html')).toHaveAttribute('data-theme','dark'))
  yield* fit(page)
  yield* step(()=>page.getByRole('button',{name:'Sign out',exact:true}).click())
  yield* step(()=>expect(page.getByLabel('One-time code')).toBeVisible())
  yield* step(()=>page.reload())
  yield* step(()=>expect(page.getByLabel('One-time code')).toBeVisible())
})))
test('screen widths, console and accessibility',({page})=>run(Effect.gen(function*(){
  for(const viewport of [1536,1440,1280,1151,1024,901,768,440,390,320]){
    yield* step(()=>page.setViewportSize({width:viewport,height:844}))
    yield* fit(page)
  }
  const results=yield* step(()=>new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze())
  expect(results.violations.map(v=>[v.id,v.nodes[0].target,v.nodes[0].failureSummary])).toEqual([])
})))

test('passkeys and sessions are managed after verifying the owner',({page,context,browser})=>run(Effect.gen(function*(){
  // WebAuthn requires a hostname. The same local Worker is accessible on localhost.
  const origin=service.origin.replace('127.0.0.1','localhost')
  const signIn=Effect.fn('test.codeSignIn')(function*(target:Page){
    const ticket=yield* service.admin<{code:string}>(service.origin,'/admin/ticket')
    yield* step(()=>target.goto(origin))
    yield* step(()=>target.getByLabel('One-time code').fill(ticket.code))
    yield* step(()=>target.getByRole('button',{name:'Continue'}).click())
    yield* step(()=>expect(target.getByRole('heading',{name:'Overview'})).toBeVisible())
  })
  const cdp=yield* step(()=>context.newCDPSession(page))
  yield* step(()=>cdp.send('WebAuthn.enable'))
  const device=Effect.fn('test.authenticator')(function*(){
    return (yield* step(()=>cdp.send('WebAuthn.addVirtualAuthenticator',{options:{
      protocol:'ctap2',transport:'internal',hasResidentKey:true,hasUserVerification:true,isUserVerified:true,automaticPresenceSimulation:true
    }}))).authenticatorId
  })
  const qa=process.env.BRANCHLINE_QA_DIR
  let authenticatorId=yield* device()
  yield* Effect.gen(function*(){
    yield* signIn(page)
    yield* step(()=>page.getByRole('button',{name:'Settings'}).click())
    const settings=page.locator('.settings')
    const dialog=page.getByRole('dialog')
    const add=settings.getByRole('button',{name:'Add a passkey'})
    const remove=settings.getByRole('button',{name:/^Remove passkey/})
    yield* step(()=>add.click())
    yield* step(()=>expect(settings).toContainText('1 registered passkey.'))
    yield* step(()=>expect(remove).toBeDisabled())
    yield* step(()=>expect(settings).toContainText('This is your only passkey'))

    // A second browser is closed remotely without a reload.
    const elsewhere=yield* step(()=>browser.newContext())
    const other=yield* step(()=>elsewhere.newPage())
    yield* signIn(other)
    yield* step(()=>settings.getByRole('button',{name:'Sign out other sessions'}).click())
    yield* step(()=>expect(page.getByText(/^Signed out \d+ other sessions?\.$/)).toBeVisible())
    yield* step(()=>expect(other.getByLabel('One-time code')).toBeVisible())
    yield* step(()=>expect(settings).toContainText('Only this session is signed in.'))
    yield* step(()=>elsewhere.close())

    yield* step(()=>settings.getByRole('button',{name:'Sign out',exact:true}).click())
    yield* step(()=>page.getByRole('button',{name:'Sign in with a passkey'}).click())
    yield* step(()=>expect(page.getByRole('heading',{name:'Overview'})).toBeVisible())

    // Present the lapsed state until the real endpoint accepts a new proof.
    let lapsed=true
    yield* step(()=>page.route('**/api/passkeys',route=>run(Effect.gen(function*(){
      const response=yield* step(()=>route.fetch())
      const body=yield* step(()=>response.json())
      yield* step(()=>route.fulfill({response,json:{...body,verified:body.verified&&!lapsed}}))
    }))))
    page.on('response',response=>{if(response.url().endsWith('/api/auth/verify')&&response.ok())lapsed=false})
    yield* step(()=>page.getByRole('button',{name:'Settings'}).click())
    yield* step(()=>expect(settings.locator('.passkeys')).toContainText('Last used'))
    yield* step(()=>add.click())
    yield* step(()=>expect(dialog).toContainText('Verify it’s you'))
    for(const width of [1280,390,320]){
      yield* step(()=>page.setViewportSize({width,height:844}))
      yield* fit(page)
      expect(yield* step(()=>dialog.evaluate(el=>el.scrollWidth-el.clientWidth))).toBeLessThanOrEqual(1)
      const results=yield* step(()=>new AxeBuilder({page}).analyze())
      expect(results.violations.map(v=>[v.id,v.nodes[0].target])).toEqual([])
      if(qa&&width!==320)yield* step(()=>page.screenshot({path:join(qa,'verify-'+width+'.png')}))
    }
    yield* step(()=>dialog.getByRole('button',{name:'Verify with a passkey'}).click())
    yield* step(()=>expect(dialog).toContainText('Save a passkey on this device'))
    // A different device registers the second passkey.
    yield* step(()=>cdp.send('WebAuthn.removeVirtualAuthenticator',{authenticatorId}))
    authenticatorId=yield* device()
    yield* step(()=>dialog.getByRole('button',{name:'Add a passkey'}).click())
    yield* step(()=>expect(settings).toContainText('2 registered passkeys.'))
    yield* step(()=>expect(dialog).toHaveCount(0))

    yield* step(()=>expect(remove).toHaveCount(2))
    for(const width of [1280,390,320]){
      yield* step(()=>page.setViewportSize({width,height:844}))
      yield* fit(page)
      const results=yield* step(()=>new AxeBuilder({page}).analyze())
      expect(results.violations.map(v=>[v.id,v.nodes[0].target])).toEqual([])
      yield* step(()=>settings.locator('.passkeys').scrollIntoViewIfNeeded())
      if(qa&&width!==320)yield* step(()=>page.screenshot({path:join(qa,'passkeys-'+width+'.png')}))
    }
    yield* step(()=>remove.first().click())
    yield* step(()=>dialog.getByRole('button',{name:'Cancel'}).click())
    yield* step(()=>expect(remove).toHaveCount(2))
    // The server's refusal reopens verification even if this page is stale.
    yield* step(()=>page.route('**/api/auth/remove',route=>{
      lapsed=true
      return route.fulfill({status:403,json:{error:'Verify it’s you before removing a passkey.'}})
    },{times:1}))
    yield* step(()=>remove.first().click())
    yield* step(()=>dialog.getByRole('button',{name:'Remove passkey'}).click())
    yield* step(()=>dialog.getByRole('button',{name:'Verify with a passkey'}).click())
    yield* step(()=>dialog.getByRole('button',{name:'Remove passkey'}).click())
    yield* step(()=>expect(settings).toContainText('1 registered passkey.'))
    yield* step(()=>expect(remove).toHaveCount(1))
    yield* step(()=>expect(remove).toBeDisabled())
    yield* fit(page)

    // The remaining passkey belongs to the second device and still works.
    yield* step(()=>settings.getByRole('button',{name:'Sign out',exact:true}).click())
    yield* step(()=>page.getByRole('button',{name:'Sign in with a passkey'}).click())
    yield* step(()=>expect(page.getByRole('heading',{name:'Overview'})).toBeVisible())
  }).pipe(Effect.ensuring(Effect.gen(function*(){
    yield* step(()=>cdp.send('WebAuthn.removeVirtualAuthenticator',{authenticatorId}))
    yield* step(()=>cdp.send('WebAuthn.disable'))
  }).pipe(Effect.orDie)))
})))

test('open the exact verification for a Worker deployment and return to the release',({page})=>run(Effect.gen(function*(){
  const run:Run={...fixture().runs[0],id:'local-release',projectId:'local-branchline',source:'local',
    executor:'effect',artifact:testDigest,name:'Branchline verification',state:'passed',title:'Branchline verification',
    jobs:workflows.verify.map((name,i)=>({name,state:'passed',steps:[],duration:3,detail:'Passed',
      timing:{readyMs:[0,3000,3000,6000,9000,12000][i],startMs:[0,3000,3000,6000,9000,12000][i],elapsedMs:3000,
        needs:[[],['Blood policy'],['Blood policy'],['Unit tests'],['Build dashboard'],
          ['Type checks','Unit tests','Build dashboard','Worker preview']][i]}}))}
  yield* service.admin(service.origin,'/admin/run',run)
  const {version}=yield* service.admin<{version:string}>(service.origin,'/admin/status')
  yield* service.admin(service.origin,'/admin/release',{runId:run.id,version,deployer:'alchemy'})
  yield* step(()=>page.goto(service.origin+'/deployments'))
  yield* step(()=>page.locator('.listing.entry').filter({hasText:'branchline'}).first().click())
  const dialog=page.getByRole('dialog')
  yield* step(()=>expect(dialog).toContainText('Cloudflare version'))
  yield* step(()=>expect(dialog.getByText('Alchemy',{exact:true})).toBeVisible())
  yield* step(()=>expect(dialog.getByText('Open on GitHub')).toHaveCount(0))
  yield* step(()=>dialog.getByRole('button',{name:/Branchline verification/}).click())
  yield* step(()=>expect(dialog).toContainText('Bundle SHA-256'))
  yield* step(()=>expect(dialog.getByText('Blood',{exact:true})).toBeVisible())
  yield* step(()=>expect(dialog.getByText('Effect',{exact:true})).toBeVisible())
  yield* step(()=>expect(dialog.locator('.job-row')).toHaveCount(6))
  yield* step(()=>expect(dialog.locator('.time-interval')).toHaveCount(6))
  yield* step(()=>expect(dialog).toContainText('3s in parallel'))
  yield* step(()=>dialog.getByRole('button',{name:/Build dashboard/}).click())
  yield* step(()=>expect(dialog).toContainText('Requires Unit tests'))
  yield* step(()=>page.setViewportSize({width:320,height:760}))
  yield* fit(page)
  expect(yield* step(()=>dialog.evaluate(el=>el.scrollWidth-el.clientWidth))).toBeLessThanOrEqual(1)
  yield* step(()=>dialog.getByRole('button',{name:'Production deployment'}).click())
  yield* step(()=>expect(dialog).toContainText('Release verification'))
})))

test('an idle queue receives signed updates, resolves a failure and signs out across tabs',({page,context})=>run(Effect.gen(function*(){
  const requests:string[]=[]
  const frames:string[]=[]
  page.on('request',request=>requests.push(new URL(request.url()).pathname))
  page.on('websocket',ws=>ws.on('framereceived',frame=>frames.push(String(frame.payload))))
  yield* step(()=>page.reload())
  const sync=page.getByRole('button',{name:/Refresh workspace/})
  yield* step(()=>expect(sync).toHaveAttribute('title',/Live dashboard/))
  const example=fixture().runs[0]
  const at=new Date(Date.now()+1000).toISOString()
  const check:Run={...example,projectId:'gh-1',source:'local',number:0,id:'local-live-1',
    name:'Verify policies',sha:'e'.repeat(40),startedAt:at,updatedAt:at,workflowId:500}
  yield* service.admin(service.origin,'/admin/run',check)
  const first=page.locator('.queue-row').first()
  yield* step(()=>expect(first).toContainText(check.name))
  yield* step(()=>first.focus())
  yield* step(()=>page.keyboard.press('Enter'))
  yield* step(()=>expect(page.locator('dialog .step.failed')).toContainText('Archive'))
  yield* step(()=>page.keyboard.press('Escape'))
  yield* step(()=>expect(first).toBeFocused())
  const then=new Date(Date.parse(at)+1000).toISOString()
  yield* service.admin(service.origin,'/admin/run',{...check,id:'local-live-2',state:'passed',jobs:[],startedAt:then,updatedAt:then})
  yield* step(()=>expect(page.locator('.queue-row').filter({hasText:check.name})).toHaveCount(0))
  expect(frames.length).toBeGreaterThanOrEqual(2)
  expect(frames.every(frame=>frame==='changed')).toBe(true)
  expect(requests).not.toContain('/api/workspace')
  const other=yield* step(()=>context.newPage())
  yield* step(()=>other.goto(service.origin))
  yield* step(()=>expect(other.getByRole('heading',{name:'Overview'})).toBeVisible())
  yield* step(()=>other.getByRole('button',{name:'Settings'}).click())
  yield* step(()=>other.getByRole('button',{name:'Sign out',exact:true}).click())
  yield* step(()=>expect(page.getByLabel('One-time code')).toBeVisible())
  yield* step(()=>expect(page.locator('.queue-row')).toHaveCount(0))
  yield* step(()=>other.close())
})))

test('a lost notification is recovered on reconnect without reloading the page',({page})=>run(Effect.gen(function*(){
  const connections:WebSocketRoute[]=[]
  yield* step(()=>page.routeWebSocket('**/api/events',socket=>{
    connections.push(socket)
    // Deliberately lose the first notification, then use the real Worker.
    if(connections.length>1)socket.connectToServer()
  }))
  yield* step(()=>page.reload())
  const sync=page.getByRole('button',{name:/Refresh workspace/})
  yield* step(()=>expect(sync).toHaveAttribute('title',/Live dashboard/))
  yield* step(()=>page.waitForLoadState('networkidle'))
  const at=new Date(Date.now()+3000).toISOString()
  const missed:Run={...fixture().runs[0],source:'local',number:0,id:'local-lost',name:'Check reconnect',sha:'d'.repeat(40),
    startedAt:at,updatedAt:at,workflowId:501}
  yield* service.admin(service.origin,'/admin/run',missed)
  const row=page.locator('.queue-row').filter({hasText:missed.name})
  yield* step(()=>expect(row).toHaveCount(0))
  yield* step(()=>connections[0].close({code:1012}))
  yield* step(()=>expect(row).toHaveCount(1))
  yield* step(()=>expect(sync).toHaveAttribute('title',/Live dashboard/))
  expect(connections.length).toBeGreaterThan(1)
})))
