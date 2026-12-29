import * as Effect from 'effect/Effect'
import * as Scope from 'effect/Scope'
import * as Exit from 'effect/Exit'
import {join} from 'node:path'
import {run,step} from './runtime.ts'
import {test} from '@e2e-dev/web'
import {expect} from 'e2e'
import type {WebScreen} from '@e2e-dev/web/engine'
import {audit,captureImage,surface} from './web.ts'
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
test.beforeEach(({screen})=>run(Effect.gen(function*(){
  errors.length=0
  screen.errors.subscribe(error=>errors.push(error.message))
  const ticket=yield* service.admin<{code:string}>(service.origin,'/admin/ticket')
  yield* step(()=>screen.navigate(service.origin))
  yield* step(()=>screen.getByLabel('One-time code',{exact:false}).fill(ticket.code))
  yield* step(()=>screen.getByRole('button',{name:'Continue',exact:false}).tap())
  yield* step(()=>expect(screen.getByRole('heading',{name:'Overview',exact:false})).toBeVisible())
})))
test.afterEach(()=>{expect(errors).toEqual([])})

const fit=Effect.fn('browser.fit')(function*(screen:WebScreen){
  yield* step(()=>screen.evaluate('() => document.fonts.ready.then(()=>true)'))
  const result=yield* step(()=>screen.evaluate(()=>({
    width:innerWidth,excess:document.documentElement.scrollWidth-innerWidth,
    names:[...document.querySelectorAll('body *')].filter(e=>e.getBoundingClientRect().right>innerWidth+1).map(e=>e.getAttribute('class')).slice(0,10)
  })))
  expect(result.excess,'Viewport '+result.width+' overflow at '+result.names.join(' ')).toBeLessThanOrEqual(1)
})
test('queue scope and counts, dates, failed step, dismiss and return focus',({screen})=>run(Effect.gen(function*(){
  yield* step(()=>expect(screen.locator('.queue-row')).toHaveCount(3))
  yield* step(()=>screen.getByLabel('Filter by project',{exact:false}).selectOption({value:'gh-1'}))
  yield* step(()=>expect(screen.locator('.queue-row')).toHaveCount(2))
  yield* step(()=>expect(screen.locator('.metrics')).toContainText('0.0%'))
  yield* step(()=>screen.getByRole('button',{name:/^Failed CI/}).tap())
  const row=screen.locator('.queue-row')
  yield* step(()=>expect(row).toHaveCount(1))
  yield* step(()=>row.focus())
  yield* step(()=>screen.keyboard.press('Enter'))
  yield* step(()=>expect(screen.locator('.step.failed')).toContainText('Archive'))
  const commit=screen.getByRole('button',{name:/action revision/})
  yield* step(()=>expect(commit).toHaveText('a'.repeat(8)))
  yield* step(()=>expect(commit).toHaveAccessibleName(/^a{8} · Show full/))
  yield* step(()=>commit.tap())
  yield* step(()=>expect(commit).toHaveText('a'.repeat(40)))
  yield* step(()=>expect(commit).toHaveAccessibleName(/^a{40} · Shorten/))
  const checks=yield* audit(screen,'document',{type:'rule',values:['label-content-name-mismatch']})
  expect(checks.violations.map(v=>v.id)).toEqual([])
  yield* step(()=>commit.tap())
  yield* step(()=>screen.getByRole('button',{name:/Package/}).tap())
  yield* step(()=>expect(screen.locator('.step.failed')).toHaveCount(0))
  yield* step(()=>screen.keyboard.press('Escape'))
  yield* step(()=>expect(row).toBeFocused())
  yield* step(()=>screen.getByLabel('Activity period',{exact:false}).selectOption({value:'7'}))
  yield* step(()=>expect(screen.locator('.column')).toHaveCount(7))
  yield* step(()=>screen.locator('.column').last().tap())
  yield* step(()=>expect(screen.locator('.result-count')).toContainText('1 run'))
  yield* step(()=>screen.back())
  yield* step(()=>expect(screen.getByLabel('Activity period',{exact:false})).toHaveValue('7'))
  yield* step(()=>expect(screen.getByLabel('Filter by project',{exact:false})).toHaveValue('gh-1'))
})))
test('an exact private link survives a fresh sign-in and never falls through to a different attempt',({screen,context})=>run(Effect.gen(function*(){
  const path='/#run/gh-1/run-12/1'
  yield* step(()=>screen.getByLabel('Filter by project',{exact:false}).selectOption({value:'gh-1'}))
  yield* step(()=>screen.locator('.queue-row').filter({hasText:'Build'}).first().tap())
  const copy=screen.getByRole('button',{name:'Copy private link',exact:false})
  yield* step(()=>expect(copy).toBeVisible())
  expect(new URL((yield* step(()=>screen.url()))).hash).toBe(path.slice(1))
  const live=surface(context)
  yield* step(()=>live.browser().send('Browser.grantPermissions',{origin:service.origin,
    browserContextId:live.contextId(),permissions:['clipboardReadWrite','clipboardSanitizedWrite']}))
  yield* step(()=>copy.tap())
  yield* step(()=>expect(screen.getByRole('button',{name:'Copied',exact:true})).toBeVisible())
  expect(yield* step(()=>screen.evaluate(()=>navigator.clipboard.readText()))).toBe(service.origin+path)
  yield* step(()=>screen.keyboard.press('Escape'))
  expect(new URL((yield* step(()=>screen.url()))).hash).toBe('')
  yield* step(()=>context.clearCookies())
  yield* step(()=>screen.navigate(service.origin+path))
  yield* step(()=>expect(screen.getByLabel('One-time code',{exact:false})).toBeVisible())
  yield* step(()=>expect(screen.locator('.step.failed')).toHaveCount(0))
  const ticket=yield* service.admin<{code:string}>(service.origin,'/admin/ticket')
  yield* step(()=>screen.getByLabel('One-time code',{exact:false}).fill(ticket.code))
  yield* step(()=>screen.getByRole('button',{name:'Continue',exact:false}).tap())
  yield* step(()=>expect(screen.locator('.step.failed')).toContainText('Archive'))
  yield* step(()=>screen.reload())
  yield* step(()=>expect(screen.locator('.step.failed')).toContainText('Archive'))
  yield* step(()=>screen.navigate(service.origin+'/#run/gh-1/run-12/2'))
  yield* step(()=>expect(screen.getByText(/no longer in the current snapshot/)).toBeVisible())
  yield* step(()=>expect(screen.getByRole('dialog')).toHaveCount(0))
  expect(new URL((yield* step(()=>screen.url()))).hash).toBe('')
})))
test('global keyboard search, project and detail routes',({screen,context})=>run(Effect.gen(function*(){
  yield* step(()=>screen.keyboard.press('Control+k'))
  const box=screen.getByRole('combobox',{name:/Search projects/})
  yield* step(()=>box.fill('#7'))
  yield* step(()=>screen.keyboard.press('Enter'))
  yield* step(()=>expect(screen.getByRole('dialog')).toContainText('Fix tooltip spacing'))
  yield* step(()=>expect(screen.locator('.failure-note li')).toHaveText('Check formatting'))
  yield* step(()=>expect(screen.getByRole('region',{name:'Merge and deployment',exact:false})).toContainText('Refs changed'))
  yield* step(()=>expect(screen.getByText('Previous base',{exact:false})).toBeVisible())
  yield* step(()=>expect(screen.getByText('Previous head',{exact:false})).toBeVisible())
  yield* step(()=>expect(screen.getByRole('link',{name:'See checks on GitHub',exact:false})).toHaveAttribute('href','https://github.com/studio/mobile/pull/7/checks'))
  yield* step(()=>screen.getByRole('button',{name:'mobile',exact:true}).tap())
  yield* step(()=>expect(screen.locator('h1')).toHaveText('mobile'))
  let switched=false
  yield* step(()=>context.route('**/api/catalog?*tab=issues*',route=>run(Effect.gen(function*(){
    const response=yield* step(()=>route.fetch())
    if(!switched){
      // Observe the DOM before the catalog response. The previous run must
      // already be unavailable even when the next tab has not arrived.
      switched=(yield* step(()=>screen.getByText('Loading issues…',{exact:false}).isVisible()))&&
        (yield* step(()=>screen.locator('.listing.entry').count()))===0
    }
    const body=yield* step(()=>response.body())
    yield* step(()=>route.fulfill({status:response.status,body,contentType:response.headers['content-type']}))
  }))))
  yield* step(()=>screen.getByRole('button',{name:/Issues 1/}).tap())
  yield* step(()=>screen.locator('.listing.entry').first().tap())
  yield* step(()=>expect(screen.getByRole('dialog')).toContainText('Update the docs'))
  expect(switched).toBe(true)
  yield* step(()=>screen.keyboard.press('Escape'))
  yield* step(()=>screen.getByRole('link',{name:'Deployments',exact:true}).tap())
  yield* step(()=>screen.locator('.listing.entry').first().tap())
  yield* step(()=>expect(screen.getByRole('dialog')).toContainText('Production'))
  yield* step(()=>screen.keyboard.press('Escape'))
  yield* step(()=>screen.getByRole('link',{name:'CI/CD',exact:true}).tap())
  yield* step(()=>screen.getByRole('button',{name:'Next',exact:false}).tap())
  yield* step(()=>expect(screen.locator('.pagination')).toContainText('26–34'))
  yield* step(()=>screen.getByRole('combobox',{name:'Status',exact:false}).selectOption({value:'failed'}))
  yield* step(()=>expect(screen.locator('.listing.entry')).toHaveCount(1))
  yield* step(()=>screen.locator('.field input').fill('no-such-workflow'))
  yield* step(()=>screen.getByRole('button',{name:'Clear filters',exact:false}).tap())
  yield* step(()=>expect(screen.locator('.listing.entry')).toHaveCount(25))
})))
test('create a private repository and have an issue discussion',({screen})=>run(Effect.gen(function*(){
  yield* step(()=>screen.getByRole('button',{name:'Add project',exact:false}).tap())
  yield* step(()=>screen.getByLabel('Project name',{exact:false}).fill(service.slug))
  yield* step(()=>screen.getByRole('button',{name:'Create repository',exact:false}).tap())
  yield* step(()=>expect(screen.getByRole('heading',{name:'Your repository is empty',exact:false})).toBeVisible())
  yield* step(()=>screen.getByRole('button',{name:/Issues 0/}).tap())
  yield* step(()=>screen.getByRole('button',{name:'New issue',exact:false}).tap())
  yield* step(()=>screen.getByLabel('Title',{exact:true}).fill('New test issue'))
  yield* step(()=>screen.getByRole('button',{name:'Create issue',exact:false}).tap())
  yield* step(()=>screen.getByLabel('Add a comment',{exact:false}).fill('First comment'))
  yield* step(()=>screen.getByRole('button',{name:'Comment',exact:true}).tap())
  yield* step(()=>expect(screen.getByRole('dialog')).toContainText('First comment'))
  yield* step(()=>screen.getByRole('button',{name:'Close issue',exact:false}).tap())
  yield* step(()=>screen.getByRole('button',{name:'Reopen issue',exact:false}).tap())
  yield* step(()=>expect(screen.getByRole('dialog')).toContainText('Close issue'))
  yield* step(()=>screen.keyboard.press('Escape'))
  yield* step(()=>screen.getByRole('button',{name:'Pin '+service.slug}).tap())
  yield* step(()=>expect(screen.getByRole('navigation',{name:'Pinned projects',exact:false})).toContainText(service.slug))
  yield* step(()=>screen.reload())
  yield* step(()=>expect(screen.getByRole('navigation',{name:'Pinned projects',exact:false})).toContainText(service.slug))
})))
test('phone navigation, day chooser, appearance and sign out',({screen,context})=>run(Effect.gen(function*(){
  yield* step(()=>context.setViewport({width:390,height:844}))
  yield* step(()=>screen.getByLabel('Open runs by day',{exact:false}).selectOption({index:1}))
  yield* step(()=>expect(screen.getByRole('heading',{name:'CI/CD',exact:false})).toBeVisible())
  yield* step(()=>screen.getByRole('button',{name:'Open navigation',exact:false}).tap())
  yield* step(()=>screen.getByRole('button',{name:'Settings',exact:false}).tap())
  yield* step(()=>screen.getByText('Connection and performance',{exact:false}).tap())
  yield* step(()=>expect(screen.locator('.performance')).toContainText('Response times in this tab'))
  yield* step(()=>expect(screen.locator('.performance')).toContainText('median'))
  yield* fit(screen)
  yield* step(()=>screen.getByRole('button',{name:'Dark',exact:true}).tap())
  yield* step(()=>screen.reload())
  yield* step(()=>expect(screen.locator('html')).toHaveAttribute('data-theme','dark'))
  yield* fit(screen)
  yield* step(()=>screen.getByRole('button',{name:'Sign out',exact:true}).tap())
  yield* step(()=>expect(screen.getByLabel('One-time code',{exact:false})).toBeVisible())
  yield* step(()=>screen.reload())
  yield* step(()=>expect(screen.getByLabel('One-time code',{exact:false})).toBeVisible())
})))
test('screen widths, console and accessibility',({screen,context})=>run(Effect.gen(function*(){
  for(const viewport of [1536,1440,1280,1151,1024,901,768,440,390,320]){
    yield* step(()=>context.setViewport({width:viewport,height:844}))
    yield* fit(screen)
  }
  const results=yield* audit(screen,'document',{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa']})
  expect(results.violations.map(v=>[v.id,v.nodes[0].target,v.nodes[0].failureSummary])).toEqual([])
})))

test('passkeys and sessions are managed after verifying the owner',({screen,context,launch})=>run(Effect.gen(function*(){
  // WebAuthn requires a hostname. The same local Worker is accessible on localhost.
  const origin=service.origin.replace('127.0.0.1','localhost')
  const signIn=Effect.fn('test.codeSignIn')(function*(target:WebScreen){
    const ticket=yield* service.admin<{code:string}>(service.origin,'/admin/ticket')
    yield* step(()=>target.navigate(origin))
    yield* step(()=>target.getByLabel('One-time code',{exact:false}).fill(ticket.code))
    yield* step(()=>target.getByRole('button',{name:'Continue',exact:false}).tap())
    yield* step(()=>expect(target.getByRole('heading',{name:'Overview',exact:false})).toBeVisible())
  })
  const cdp=surface(context).page()
  yield* step(()=>cdp.send('WebAuthn.enable'))
  const device=Effect.fn('test.authenticator')(function*(){
    return (yield* step(()=>cdp.send('WebAuthn.addVirtualAuthenticator',{options:{
      protocol:'ctap2',transport:'internal',hasResidentKey:true,hasUserVerification:true,isUserVerified:true,automaticPresenceSimulation:true
    }}))).authenticatorId
  })
  const qa=process.env.BRANCHLINE_QA_DIR
  let authenticatorId=yield* device()
  yield* Effect.gen(function*(){
    yield* signIn(screen)
    yield* step(()=>screen.getByRole('button',{name:'Settings',exact:false}).tap())
    const settings=screen.locator('.settings')
    const dialog=screen.getByRole('dialog')
    const add=settings.getByRole('button',{name:'Add a passkey',exact:false})
    const remove=settings.getByRole('button',{name:/^Remove passkey/})
    yield* step(()=>add.tap())
    yield* step(()=>expect(settings).toContainText('1 registered passkey.'))
    yield* step(()=>expect(remove).toBeDisabled())
    yield* step(()=>expect(settings).toContainText('This is your only passkey'))

    // A second browser is closed remotely without a reload.
    const elsewhere=yield* step(()=>launch({name:'other-device'}))
    const other=elsewhere.screen
    yield* signIn(other)
    yield* step(()=>settings.getByRole('button',{name:'Sign out other sessions',exact:false}).tap())
    yield* step(()=>expect(screen.getByText(/^Signed out \d+ other sessions?\.$/)).toBeVisible())
    yield* step(()=>expect(other.getByLabel('One-time code',{exact:false})).toBeVisible())
    yield* step(()=>expect(settings).toContainText('Only this session is signed in.'))
    yield* step(()=>elsewhere.dispose())

    yield* step(()=>settings.getByRole('button',{name:'Sign out',exact:true}).tap())
    yield* step(()=>screen.getByRole('button',{name:'Sign in with a passkey',exact:false}).tap())
    yield* step(()=>expect(screen.getByRole('heading',{name:'Overview',exact:false})).toBeVisible())

    // Present the lapsed state until the real endpoint accepts a new proof.
    const proofs=yield* step(()=>context.trackRequests('**/api/auth/verify',{captureBodies:false}))
    yield* step(()=>context.route('**/api/passkeys',route=>run(Effect.gen(function*(){
      const response=yield* step(()=>route.fetch())
      const body=yield* step(()=>response.json<{verified:boolean}>())
      const verified=body.verified&&proofs.requests().some(r=>r.response?.status===200)
      yield* step(()=>route.fulfill({status:response.status,json:{...body,verified}}))
    }))))
    yield* step(()=>screen.getByRole('button',{name:'Settings',exact:false}).tap())
    yield* step(()=>expect(screen.locator('.passkeys',{within:settings})).toContainText('Last used'))
    yield* step(()=>add.tap())
    yield* step(()=>expect(dialog).toContainText('Verify it’s you'))
    for(const width of [1280,390,320]){
      yield* step(()=>context.setViewport({width,height:844}))
      yield* fit(screen)
      expect(yield* step(()=>screen.evaluate(()=>{const el=document.querySelector('dialog[open]')!;return el.scrollWidth-el.clientWidth}))).toBeLessThanOrEqual(1)
      const results=yield* audit(screen)
      expect(results.violations.map(v=>[v.id,v.nodes[0].target])).toEqual([])
      if(qa&&width!==320)yield* captureImage(screen,join(qa,'verify-'+width+'.png'))
    }
    yield* step(()=>dialog.getByRole('button',{name:'Verify with a passkey',exact:false}).tap())
    yield* step(()=>expect(dialog).toContainText('Save a passkey on this device'))
    // A different device registers the second passkey.
    yield* step(()=>cdp.send('WebAuthn.removeVirtualAuthenticator',{authenticatorId}))
    authenticatorId=yield* device()
    yield* step(()=>dialog.getByRole('button',{name:'Add a passkey',exact:false}).tap())
    yield* step(()=>expect(settings).toContainText('2 registered passkeys.'))
    yield* step(()=>expect(dialog).toHaveCount(0))

    yield* step(()=>expect(remove).toHaveCount(2))
    for(const width of [1280,390,320]){
      yield* step(()=>context.setViewport({width,height:844}))
      yield* fit(screen)
      const results=yield* audit(screen)
      expect(results.violations.map(v=>[v.id,v.nodes[0].target])).toEqual([])
      yield* step(()=>screen.locator('.passkeys',{within:settings}).scrollIntoView())
      if(qa&&width!==320)yield* captureImage(screen,join(qa,'passkeys-'+width+'.png'))
    }
    yield* step(()=>remove.first().tap())
    yield* step(()=>dialog.getByRole('button',{name:'Cancel',exact:false}).tap())
    yield* step(()=>expect(remove).toHaveCount(2))
    // The server's refusal reopens verification even if this page is stale.
    yield* step(()=>context.route('**/api/auth/remove',route=>{
      proofs.clear()
      return route.fulfill({status:403,json:{error:'Verify it’s you before removing a passkey.'}})
    },{times:1}))
    yield* step(()=>remove.first().tap())
    yield* step(()=>dialog.getByRole('button',{name:'Remove passkey',exact:false}).tap())
    yield* step(()=>dialog.getByRole('button',{name:'Verify with a passkey',exact:false}).tap())
    yield* step(()=>dialog.getByRole('button',{name:'Remove passkey',exact:false}).tap())
    yield* step(()=>expect(settings).toContainText('1 registered passkey.'))
    yield* step(()=>expect(remove).toHaveCount(1))
    yield* step(()=>expect(remove).toBeDisabled())
    yield* fit(screen)

    // The remaining passkey belongs to the second device and still works.
    yield* step(()=>settings.getByRole('button',{name:'Sign out',exact:true}).tap())
    yield* step(()=>screen.getByRole('button',{name:'Sign in with a passkey',exact:false}).tap())
    yield* step(()=>expect(screen.getByRole('heading',{name:'Overview',exact:false})).toBeVisible())
  }).pipe(Effect.ensuring(Effect.gen(function*(){
    yield* step(()=>cdp.send('WebAuthn.removeVirtualAuthenticator',{authenticatorId}))
    yield* step(()=>cdp.send('WebAuthn.disable'))
  }).pipe(Effect.orDie)))
})))

test('open the exact verification for a Worker deployment and return to the release',({screen,context})=>run(Effect.gen(function*(){
  const run:Run={...fixture().runs[0],id:'local-release',projectId:'local-branchline',source:'local',
    executor:'effect',artifact:testDigest,name:'Branchline verification',state:'passed',title:'Branchline verification',
    jobs:workflows.verify.map((name,i)=>({name,state:'passed',steps:[],duration:3,detail:'Passed',
      timing:{readyMs:[0,3000,3000,6000,9000,12000][i],startMs:[0,3000,3000,6000,9000,12000][i],elapsedMs:3000,
        needs:[[],['Blood policy'],['Blood policy'],['Unit tests'],['Build dashboard'],
          ['Type checks','Unit tests','Build dashboard','Worker preview']][i]}}))}
  yield* service.admin(service.origin,'/admin/run',run)
  const {version}=yield* service.admin<{version:string}>(service.origin,'/admin/status')
  yield* service.admin(service.origin,'/admin/release',{runId:run.id,version,deployer:'alchemy'})
  yield* step(()=>screen.navigate(service.origin+'/deployments'))
  yield* step(()=>screen.locator('.listing.entry').filter({hasText:'branchline'}).first().tap())
  const dialog=screen.getByRole('dialog')
  yield* step(()=>expect(dialog).toContainText('Cloudflare version'))
  yield* step(()=>expect(dialog.getByText('Alchemy',{exact:true})).toBeVisible())
  yield* step(()=>expect(dialog.getByText('Open on GitHub',{exact:false})).toHaveCount(0))
  yield* step(()=>dialog.getByRole('button',{name:/Branchline verification/}).tap())
  yield* step(()=>expect(dialog).toContainText('Bundle SHA-256'))
  yield* step(()=>expect(dialog.getByText('Blood',{exact:true})).toBeVisible())
  yield* step(()=>expect(dialog.getByText('Effect',{exact:true})).toBeVisible())
  yield* step(()=>expect(screen.locator('.job-row',{within:dialog})).toHaveCount(6))
  yield* step(()=>expect(screen.locator('.time-interval',{within:dialog})).toHaveCount(6))
  yield* step(()=>expect(dialog).toContainText('3s in parallel'))
  yield* step(()=>dialog.getByRole('button',{name:/Build dashboard/}).tap())
  yield* step(()=>expect(dialog).toContainText('Requires Unit tests'))
  yield* step(()=>context.setViewport({width:320,height:760}))
  yield* fit(screen)
  expect(yield* step(()=>screen.evaluate(()=>{const el=document.querySelector('dialog[open]')!;return el.scrollWidth-el.clientWidth}))).toBeLessThanOrEqual(1)
  yield* step(()=>dialog.getByRole('button',{name:'Production deployment',exact:false}).tap())
  yield* step(()=>expect(dialog).toContainText('Release verification'))
})))

test('an idle queue receives signed updates, resolves a failure and signs out across tabs',({screen,context})=>run(Effect.gen(function*(){
  const requests:string[]=[]
  const frames:string[]=[]
  const tab=surface(context).page()
  tab.on<{request:{url:string}}>('Network.requestWillBeSent',({request})=>requests.push(new URL(request.url).pathname))
  tab.on<{response:{payloadData:string}}>('Network.webSocketFrameReceived',({response})=>frames.push(response.payloadData))
  yield* step(()=>tab.send('Network.enable'))
  yield* step(()=>screen.reload())
  const sync=screen.getByRole('button',{name:/Refresh workspace/})
  yield* step(()=>expect(sync).toHaveAttribute('title',/Live dashboard/))
  const example=fixture().runs[0]
  const at=new Date(Date.now()+1000).toISOString()
  const check:Run={...example,projectId:'gh-1',source:'local',number:0,id:'local-live-1',
    name:'Verify policies',sha:'e'.repeat(40),startedAt:at,updatedAt:at,workflowId:500}
  yield* service.admin(service.origin,'/admin/run',check)
  const first=screen.locator('.queue-row').first()
  yield* step(()=>expect(first).toContainText(check.name))
  yield* step(()=>first.focus())
  yield* step(()=>screen.keyboard.press('Enter'))
  yield* step(()=>expect(screen.locator('dialog .step.failed')).toContainText('Archive'))
  yield* step(()=>screen.keyboard.press('Escape'))
  yield* step(()=>expect(first).toBeFocused())
  const then=new Date(Date.parse(at)+1000).toISOString()
  yield* service.admin(service.origin,'/admin/run',{...check,id:'local-live-2',state:'passed',jobs:[],startedAt:then,updatedAt:then})
  yield* step(()=>expect(screen.locator('.queue-row').filter({hasText:check.name})).toHaveCount(0))
  expect(frames.length).toBeGreaterThanOrEqual(2)
  expect(frames.every(frame=>frame==='changed')).toBe(true)
  expect(requests).not.toContain('/api/workspace')
  const other=yield* step(()=>context.newScreen())
  yield* step(()=>other.navigate(service.origin))
  yield* step(()=>expect(other.getByRole('heading',{name:'Overview',exact:false})).toBeVisible())
  yield* step(()=>other.getByRole('button',{name:'Settings',exact:false}).tap())
  yield* step(()=>other.getByRole('button',{name:'Sign out',exact:true}).tap())
  yield* step(()=>expect(screen.getByLabel('One-time code',{exact:false})).toBeVisible())
  yield* step(()=>expect(screen.locator('.queue-row')).toHaveCount(0))
  yield* step(()=>other.close())
})))

test('a lost notification is recovered on reconnect without reloading the page',({screen,context})=>run(Effect.gen(function*(){
  // Keep the real socket and Worker. Drop messages on just the first
  // connection, then disconnect it to exercise the client's recovery path.
  yield* step(()=>context.addInitScript(()=>{
    const sockets:WebSocket[]=[]
    Object.assign(window,{testSockets:sockets})
    window.WebSocket=class extends WebSocket{
      constructor(url:string|URL,protocols?:string|string[]){
        super(url,protocols)
        if(new URL(url,location.href).pathname!=='/api/events')return
        sockets.push(this)
        if(sockets.length===1)this.addEventListener('message',event=>{
          event.stopImmediatePropagation()
          document.documentElement.dataset.dropped='yes'
        })
      }
    }
  }))
  yield* step(()=>screen.reload())
  const sync=screen.getByRole('button',{name:/Refresh workspace/})
  yield* step(()=>expect(sync).toHaveAttribute('title',/Live dashboard/))
  yield* step(()=>expect(screen.locator('.queue-row').first()).toBeVisible())
  const at=new Date(Date.now()+3000).toISOString()
  const missed:Run={...fixture().runs[0],source:'local',number:0,id:'local-lost',name:'Check reconnect',sha:'d'.repeat(40),
    startedAt:at,updatedAt:at,workflowId:501}
  yield* service.admin(service.origin,'/admin/run',missed)
  const row=screen.locator('.queue-row').filter({hasText:missed.name})
  yield* step(()=>expect(row).toHaveCount(0))
  yield* step(()=>expect(screen.locator('html')).toHaveAttribute('data-dropped','yes'))
  yield* step(()=>expect(row).toHaveCount(0))
  yield* step(()=>screen.evaluate('() => { window.testSockets[0].close(4000); return true }'))
  yield* step(()=>expect(row).toHaveCount(1))
  yield* step(()=>expect(sync).toHaveAttribute('title',/Live dashboard/))
  expect(yield* step(()=>screen.evaluate<number>('window.testSockets.length'))).toBeGreaterThan(1)
})))
