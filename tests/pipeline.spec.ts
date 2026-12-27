import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import * as S from 'effect/Schema'
import {test,expect} from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import {localServer,testDigest} from './local-server.ts'
import {run,step} from './runtime.ts'
import {checkArchive,suites,type Dashboard,type Project,type Run} from '../shared/model.ts'
import {overviewIndex,reference,selectionHash,ref as selection} from '../shared/overview.ts'
import {catalogFor,catalogIndex} from '../worker/catalog.ts'
import {pipelineName,queuedJobs,selfId} from '../shared/pipeline.ts'

const lifetime=Scope.makeUnsafe()
let service:Effect.Success<ReturnType<typeof localServer>>
let version:string
let experimentLink:string
const errors:string[]=[]
test.beforeAll(()=>run(Effect.gen(function*(){
  service=yield* localServer().pipe(Scope.provide(lifetime))
  const {origin,admin}=service
  const at=new Date().toISOString()
  const project:Project={id:selfId,name:'branchline',owner:'cloudflare',repositoryId:'production-test',private:true,
    head:'b'.repeat(40),branch:'main',updatedAt:at,source:'artifacts',fork:false,language:'Blood',archived:false}
  const good:Run={id:'cloud-00000000-0000-4000-8000-000000000001',projectId:selfId,source:'artifacts',runner:'cloudflare',
    executor:'effect',sha:'a'.repeat(40),title:pipelineName,name:pipelineName,event:'push',attempt:1,number:1,
    artifact:testDigest,state:'passed',branch:'main',duration:87,startedAt:new Date(Date.parse(at)-87000).toISOString(),updatedAt:at,
    jobs:queuedJobs().map((j,i)=>({...j,state:'passed',duration:i===6?40:3,
      timing:{startMs:i<=6?i*4600:68000+(i-7)*6000,elapsedMs:i===6?40000:3000},
      ...(i===6?{preview:{offsetMs:500,suites:suites.map((name,k)=>({name,state:'passed' as const,readyMs:0,
        startMs:k===2?11200:0,elapsedMs:[11200,37005,7351][k]}))}}:{})}))}
  const bad:Run={...good,startedAt:new Date(Date.parse(at)-16400).toISOString(),duration:17,number:2,sha:project.head!,id:'cloud-00000000-0000-4000-8000-000000000002',
    state:'failed',artifact:undefined,jobs:queuedJobs().map((j,i)=>({...j,
      state:i<4?'passed':i===4?'failed':'skipped',
      ...(i<=4?{timing:{startMs:i*3100,elapsedMs:2950}}:{}),detail:i===4?'A unit test failed.':undefined}))}
  version=(yield* admin<{version:string}>(origin,'/admin/status')).version
  const release={projectId:selfId,id:'worker-'+version,runId:good.id,environment:'Production',
    state:'passed',deployer:'alchemy',createdAt:at,updatedAt:at,branch:'main',sha:good.sha,actor:'Branchline CI'}
  const check:Run={...good,id:'cloud-00000000-0000-4000-8000-000000000004',branch:'pilot/preview',sha:'c'.repeat(40),
    name:'Branch checks',title:'Branch checks',checksOnly:true,comparePreview:true,event:'branch',artifact:undefined,
    number:4,startedAt:new Date(Date.parse(at)-280000).toISOString(),updatedAt:new Date(Date.parse(at)-193000).toISOString(),
    jobs:good.jobs!.slice(0,8).map(j=>!j.preview?j:{...j,preview:{offsetMs:8700,
      trial:{baseline:{wallMs:8150,processMs:15350},balanced:{wallMs:31000,processMs:57751},tests:17,inventory:'e'.repeat(64)},
      suites:j.preview.suites.map(s=>s.name!=='test:e2e'?s:{...s,elapsedMs:31000,shards:[
        {projects:['dashboard','github','pipeline'],tests:15,startMs:0,elapsedMs:31000,readyMs:0,state:'passed'},
        {projects:['project-ci','sign-in'],tests:2,startMs:22000,elapsedMs:8200,readyMs:0,state:'passed'}
      ]})}})}
  experimentLink=selectionHash(reference({type:'run',entry:check}))
  const backup=checkArchive({format:'branchline-studio-v1',savedAt:at,sequence:4,imported:null,pins:null,
    projects:[project],releases:[release],runs:[bad,good,check],issues:[],threads:[],pulls:[]})
  yield* admin(origin,'/admin/restore',backup)
})))
test.afterAll(()=>run(Scope.close(lifetime,Exit.void)))
test.beforeEach(({page})=>run(Effect.gen(function*(){
  const {origin,admin}=service
  errors.length=0
  page.on('pageerror',error=>errors.push(error.message))
  const {code}=yield* admin<{code:string}>(origin,'/admin/ticket')
  yield* step(()=>page.goto(origin+'/project?project='+selfId))
  yield* step(()=>page.getByLabel('One-time code').fill(code))
  yield* step(()=>page.getByRole('button',{name:'Continue'}).click())
  yield* step(()=>expect(page.getByRole('heading',{name:'branchline',exact:true})).toBeVisible())
})))
test.afterEach(()=>{expect(errors).toEqual([])})

test('a failed production run keeps its previous release accessible on desktop and phone',({page})=>run(Effect.gen(function*(){
  for(const width of [1440,768,390,320]){
    yield* step(()=>page.setViewportSize({width,height:844}))
    yield* step(()=>expect(page.getByText('Failed · Unit tests',{exact:true})).toBeVisible())
    yield* step(()=>expect(page.getByRole('button',{name:'Run pipeline'})).toBeVisible())
    expect(yield* step(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth))).toBeLessThanOrEqual(1)
  }
  yield* step(()=>page.getByRole('button',{name:/Latest run #2/}).click())
  const drawer=page.getByRole('dialog')
  yield* step(()=>expect(drawer.getByText('A unit test failed.')).toBeVisible())
  yield* step(()=>expect(drawer.getByRole('button',{name:'Retry pipeline'})).toBeVisible())
  yield* step(()=>expect(drawer.locator('.profile-repro code')).toHaveText('npm test'))
  yield* step(()=>expect(drawer.getByRole('button',{name:'Copy reproduction command'})).toBeVisible())
  yield* step(()=>expect(drawer.locator('.profile-repro')).toContainText('Skipped'))
  expect(yield* step(()=>drawer.locator('.dialog-scroll').evaluate(el=>el.scrollWidth-el.clientWidth))).toBeLessThanOrEqual(1)
  yield* step(()=>page.keyboard.press('Escape'))
  yield* step(()=>page.getByRole('button',{name:/Production aaaaaaaa/}).click())
  yield* step(()=>expect(drawer.getByText('Branchline CI')).toBeVisible())
  yield* step(()=>expect(drawer.getByText(version.slice(0,8),{exact:true})).toBeVisible())
  yield* step(()=>page.keyboard.press('Escape'))
  yield* step(()=>page.setViewportSize({width:1280,height:880}))
  yield* step(()=>expect(page.getByRole('dialog')).toHaveCount(0))
  const violations=(yield* step(()=>new AxeBuilder({page}).include('.project-view').analyze())).violations
  expect(violations.map(v=>v.id)).toEqual([])
})))

for(const event of ['manual','retry'] as const)test('opens the exact '+event+' attempt even if the live update wins',({page})=>run(Effect.gen(function*(){
  // Studio may publish the queued attempt over the socket before the POST
  // returns. Make that order deterministic, without running a real deployment.
  const drawer=page.getByRole('dialog')
  const before=yield* step(()=>page.request.get(service.origin+'/api/workspace'))
  const data:Dashboard=yield* step(()=>before.json())
  const bad=data.runs.find(r=>r.state==='failed')!
  const retry=event==='retry'
  const queued:Run={...bad,id:'cloud-00000000-0000-4000-8000-000000000003',
    ...(retry?{number:bad.number,attempt:2,retryOf:bad.id}:{number:3,attempt:1}),
    state:'queued',event,duration:null,jobs:queuedJobs()}
  const ref=reference({type:'run',entry:queued})
  data.runs.unshift(queued)
  const view=(url:string)=>{
    const focus=new URL(url).searchParams.get('focus')
    return catalogFor(data,overviewIndex(data,new Set()),catalogIndex(data),
      {page:'project',project:selfId,offset:0,q:'',period:'',date:'',tab:'runs',status:'',
        focus:focus?S.decodeUnknownSync(selection)(JSON.parse(focus)):null},version)
  }
  if(retry)yield* step(()=>page.getByRole('button',{name:/Latest run #2/}).click())
  yield* step(()=>page.route('**/api/checks',route=>run(Effect.gen(function*(){
    expect(route.request().postDataJSON()).toEqual({projectId:selfId,branch:'main',...(retry?{retryOf:bad.id}:{})})
    yield* step(()=>page.route('**/api/catalog?*',read=>run(step(()=>read.fulfill({json:view(read.request().url())})))))
    yield* step(()=>page.evaluate(()=>window.dispatchEvent(new Event('online'))))
    yield* step(()=>expect(page.getByRole('button',{name:retry?/Next attempt/:/Latest run #3/})).toBeVisible())
    yield* step(()=>route.fulfill({status:202,json:queued}))
  }))))
  yield* step(()=>page.getByRole('button',{name:retry?'Retry pipeline':'Run pipeline'}).click())
  yield* step(()=>expect(drawer.getByText(/Waiting for a Cloudflare runner/)).toBeVisible())
  expect(new URL(page.url()).hash).toBe(selectionHash(ref))
  yield* step(()=>page.keyboard.press('Escape'))
  yield* step(()=>page.getByRole('button',{name:'View run',exact:true}).click())
  yield* step(()=>expect(drawer.getByText('#'+queued.number+' · Attempt '+queued.attempt)).toBeVisible())
})))

test('profiles compare exact attempts, show suite waits and export local traces',({page})=>run(Effect.gen(function*(){
  yield* step(()=>page.getByRole('button',{name:/Production aaaaaaaa/}).click())
  const drawer=page.getByRole('dialog')
  yield* step(()=>drawer.getByRole('button',{name:/Build, test and deploy/}).click())
  const profile=drawer.getByRole('region',{name:'Run profile'})
  yield* step(()=>expect(profile.getByText('GitHub integration')).toBeVisible())
  yield* step(()=>expect(profile).toContainText('11.2s / 7.35s'))
  yield* step(()=>profile.getByText('Timing breakdown').click())
  for(const name of ['Profile JSON','OTLP trace']){
    const [download]=yield* Effect.all([step(()=>page.waitForEvent('download')),
      step(()=>profile.getByRole('button',{name}).click())],{concurrency:2})
    expect(download.suggestedFilename()).toContain(name==='OTLP trace'?'.otlp.json':'.json')
  }
  yield* step(()=>profile.getByRole('button',{name:'Compare'}).click())
  yield* step(()=>expect(profile.getByLabel('Compare against')).toBeVisible())
  yield* step(()=>expect(profile).toContainText('Different revisions'))
  for(const theme of ['light','dark']){
    yield* step(()=>page.locator('html').evaluate((el,value)=>el.setAttribute('data-theme',value),theme))
    for(const width of [1536,1440,1280,1024,768,390,320]){
      yield* step(()=>page.setViewportSize({width,height:895}))
      expect(yield* step(()=>drawer.locator('.dialog-scroll').evaluate(el=>el.scrollWidth-el.clientWidth))).toBeLessThanOrEqual(1)
      if(process.env.BRANCHLINE_QA_CAPTURE&&[1440,390].includes(width)){
        yield* step(()=>profile.evaluate(el=>el.scrollIntoView({block:'start'})))
        yield* step(()=>drawer.screenshot({path:'.branchline/verification/profile-'+theme+'-'+width+'.png'}))
      }
    }
    expect((yield* step(()=>new AxeBuilder({page}).include('.run-profile').analyze())).violations.map(v=>v.id)).toEqual([])
  }
  yield* step(()=>profile.getByRole('button',{name:'Close comparison'}).click())
  yield* step(()=>expect(profile.getByLabel('Compare against')).toHaveCount(0))
  yield* step(()=>page.keyboard.press('Escape'))
  yield* step(()=>page.evaluate(link=>{window.location.hash=link},experimentLink))
  yield* step(()=>expect(profile).toContainText('17 browser cases per pass'))
  yield* step(()=>expect(profile.locator('.suite-lane.shard')).toHaveCount(2))
  yield* step(()=>expect(profile).toContainText('dashboard + github + pipeline · 15 tests'))
  for(const width of [320,390,768,1024,1280,1440,1536]){
    yield* step(()=>page.setViewportSize({width,height:895}))
    expect(yield* step(()=>drawer.locator('.dialog-scroll').evaluate(el=>el.scrollWidth-el.clientWidth))).toBeLessThanOrEqual(1)
    expect(yield* step(()=>profile.locator('.suite-lane.shard').evaluateAll(rows=>rows.every(row=>{
      const icon=row.querySelector('svg')!.getBoundingClientRect()
      const name=row.children[1].getBoundingClientRect()
      return icon.right<name.left&&name.right<row.lastElementChild!.getBoundingClientRect().left
    })))).toBe(true)
    if(process.env.BRANCHLINE_QA_CAPTURE&&[1440,390].includes(width)){
      yield* step(()=>profile.evaluate(el=>el.scrollIntoView({block:'start'})))
      yield* step(()=>drawer.screenshot({path:'.branchline/verification/profile-trial-'+width+'.png'}))
    }
  }
  expect((yield* step(()=>new AxeBuilder({page}).include('.run-profile').analyze())).violations.map(v=>v.id)).toEqual([])
})))
