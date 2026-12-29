import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import * as S from 'effect/Schema'
import {test} from '@e2e-dev/web'
import {expect} from 'e2e'
import {audit,captureImage} from './web.ts'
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
test.beforeEach(({screen})=>run(Effect.gen(function*(){
  const {origin,admin}=service
  errors.length=0
  screen.errors.subscribe(error=>errors.push(error.message))
  const {code}=yield* admin<{code:string}>(origin,'/admin/ticket')
  yield* step(()=>screen.navigate(origin+'/project?project='+selfId))
  yield* step(()=>screen.getByLabel('One-time code',{exact:false}).fill(code))
  yield* step(()=>screen.getByRole('button',{name:'Continue',exact:false}).tap())
  yield* step(()=>expect(screen.getByRole('heading',{name:'branchline',exact:true})).toBeVisible())
})))
test.afterEach(()=>{expect(errors).toEqual([])})

test('a failed production run keeps its previous release accessible on desktop and phone',({screen,context})=>run(Effect.gen(function*(){
  for(const width of [1440,768,390,320]){
    yield* step(()=>context.setViewport({width,height:844}))
    yield* step(()=>expect(screen.getByText('Failed · Unit tests',{exact:true})).toBeVisible())
    yield* step(()=>expect(screen.getByRole('button',{name:'Run pipeline',exact:false})).toBeVisible())
    expect(yield* step(()=>screen.evaluate(()=>document.documentElement.scrollWidth-innerWidth))).toBeLessThanOrEqual(1)
  }
  yield* step(()=>screen.getByRole('button',{name:/Latest run #2/}).tap())
  const drawer=screen.getByRole('dialog')
  yield* step(()=>expect(drawer.getByText('A unit test failed.',{exact:false})).toBeVisible())
  yield* step(()=>expect(drawer.getByRole('button',{name:'Retry pipeline',exact:false})).toBeVisible())
  yield* step(()=>expect(screen.locator('.profile-repro code',{within:drawer})).toHaveText('npm test'))
  yield* step(()=>expect(drawer.getByRole('button',{name:'Copy reproduction command',exact:false})).toBeVisible())
  yield* step(()=>expect(screen.locator('.profile-repro',{within:drawer})).toContainText('Skipped'))
  expect(yield* step(()=>screen.evaluate(()=>{const el=document.querySelector('dialog[open] .dialog-scroll')!;return el.scrollWidth-el.clientWidth}))).toBeLessThanOrEqual(1)
  yield* step(()=>screen.keyboard.press('Escape'))
  yield* step(()=>screen.getByRole('button',{name:/Production aaaaaaaa/}).tap())
  yield* step(()=>expect(drawer.getByText('Branchline CI',{exact:false})).toBeVisible())
  yield* step(()=>expect(drawer.getByText(version.slice(0,8),{exact:true})).toBeVisible())
  yield* step(()=>screen.keyboard.press('Escape'))
  yield* step(()=>context.setViewport({width:1280,height:880}))
  yield* step(()=>expect(screen.getByRole('dialog')).toHaveCount(0))
  const violations=(yield* audit(screen,'.project-view')).violations
  expect(violations.map(v=>v.id)).toEqual([])
})))

for(const event of ['manual','retry'] as const)test('opens the exact '+event+' attempt even if the live update wins',({screen,context})=>run(Effect.gen(function*(){
  // Studio may publish the queued attempt over the socket before the POST
  // returns. Make that order deterministic, without running a real deployment.
  const drawer=screen.getByRole('dialog')
  const data=yield* step(()=>screen.evaluate<string>("() => fetch('/api/workspace').then(r=>r.text())")).pipe(Effect.map(raw=>JSON.parse(raw) as Dashboard))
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
  if(retry)yield* step(()=>screen.getByRole('button',{name:/Latest run #2/}).tap())
  yield* step(()=>context.route('**/api/checks',route=>run(Effect.gen(function*(){
    expect(JSON.parse(route.request.postData!)).toEqual({projectId:selfId,branch:'main',...(retry?{retryOf:bad.id}:{})})
    yield* step(()=>context.route('**/api/catalog?*',read=>run(step(()=>read.fulfill({body:JSON.stringify(view(read.request.url)),contentType:'application/json'})))))
    yield* step(()=>screen.evaluate(()=>window.dispatchEvent(new Event('online'))))
    yield* step(()=>expect(screen.getByRole('button',{name:retry?/Next attempt/:/Latest run #3/})).toBeVisible())
    yield* step(()=>route.fulfill({status:202,body:JSON.stringify(queued),contentType:'application/json'}))
  }))))
  yield* step(()=>screen.getByRole('button',{name:retry?'Retry pipeline':'Run pipeline'}).tap())
  yield* step(()=>expect(drawer.getByText(/Waiting for a Cloudflare runner/)).toBeVisible())
  expect(new URL((yield* step(()=>screen.url()))).hash).toBe(selectionHash(ref))
  yield* step(()=>screen.keyboard.press('Escape'))
  yield* step(()=>screen.getByRole('button',{name:'View run',exact:true}).tap())
  yield* step(()=>expect(drawer.getByText('#'+queued.number+' · Attempt '+queued.attempt)).toBeVisible())
})))

test('profiles compare exact attempts, show suite waits and export local traces',({screen,context})=>run(Effect.gen(function*(){
  yield* step(()=>screen.getByRole('button',{name:/Production aaaaaaaa/}).tap())
  const drawer=screen.getByRole('dialog')
  yield* step(()=>drawer.getByRole('button',{name:/Build, test and deploy/}).tap())
  const profile=drawer.getByRole('region',{name:'Run profile',exact:false})
  yield* step(()=>expect(profile.getByText('GitHub integration',{exact:false})).toBeVisible())
  yield* step(()=>expect(profile).toContainText('11.2s / 7.35s'))
  yield* step(()=>profile.getByText('Timing breakdown',{exact:false}).tap())
  for(const name of ['Profile JSON','OTLP trace']){
    const download=yield* step(()=>context.waitForDownload(()=>profile.getByRole('button',{name}).tap()))
    expect(download.suggestedFilename).toContain(name==='OTLP trace'?'.otlp.json':'.json')
  }
  yield* step(()=>profile.getByRole('button',{name:'Compare',exact:false}).tap())
  yield* step(()=>expect(profile.getByLabel('Compare against',{exact:false})).toBeVisible())
  yield* step(()=>expect(profile).toContainText('Different revisions'))
  for(const theme of ['light','dark']){
    yield* step(()=>screen.evaluate(value=>{document.documentElement.setAttribute('data-theme',value);return true},theme))
    for(const width of [1536,1440,1280,1024,768,390,320]){
      yield* step(()=>context.setViewport({width,height:895}))
      expect(yield* step(()=>screen.evaluate(()=>{const el=document.querySelector('dialog[open] .dialog-scroll')!;return el.scrollWidth-el.clientWidth}))).toBeLessThanOrEqual(1)
      if(process.env.BRANCHLINE_QA_CAPTURE&&[1440,390].includes(width)){
        yield* step(()=>screen.evaluate(()=>{document.querySelector('.run-profile')!.scrollIntoView({block:'start'});return true}))
        yield* captureImage(drawer,'.branchline/verification/profile-'+theme+'-'+width+'.png')
      }
    }
    expect((yield* audit(screen,'.run-profile')).violations.map(v=>v.id)).toEqual([])
  }
  yield* step(()=>profile.getByRole('button',{name:'Close comparison',exact:false}).tap())
  yield* step(()=>expect(profile.getByLabel('Compare against',{exact:false})).toHaveCount(0))
  yield* step(()=>screen.keyboard.press('Escape'))
  yield* step(()=>screen.evaluate(link=>{window.location.hash=link;return true},experimentLink))
  yield* step(()=>expect(profile).toContainText('17 browser cases per pass'))
  yield* step(()=>expect(screen.locator('.suite-lane.shard',{within:profile})).toHaveCount(2))
  yield* step(()=>expect(profile).toContainText('dashboard + github + pipeline · 15 tests'))
  for(const width of [320,390,768,1024,1280,1440,1536]){
    yield* step(()=>context.setViewport({width,height:895}))
    expect(yield* step(()=>screen.evaluate(()=>{const el=document.querySelector('dialog[open] .dialog-scroll')!;return el.scrollWidth-el.clientWidth}))).toBeLessThanOrEqual(1)
    expect(yield* step(()=>screen.evaluate(()=>[...document.querySelectorAll('.run-profile .suite-lane.shard')].every(row=>{
      const icon=row.querySelector('svg')!.getBoundingClientRect()
      const name=row.children[1].getBoundingClientRect()
      return icon.right<name.left&&name.right<row.lastElementChild!.getBoundingClientRect().left
    })))).toBe(true)
    if(process.env.BRANCHLINE_QA_CAPTURE&&[1440,390].includes(width)){
      yield* step(()=>screen.evaluate(()=>{document.querySelector('.run-profile')!.scrollIntoView({block:'start'});return true}))
      yield* captureImage(drawer,'.branchline/verification/profile-trial-'+width+'.png')
    }
  }
  expect((yield* audit(screen,'.run-profile')).violations.map(v=>v.id)).toEqual([])
})))
