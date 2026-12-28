import {strict as assert} from 'node:assert'
import {randomUUID} from 'node:crypto'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {checkArchive,strict,type Job} from '../shared/model.ts'
import {changeResult,inspection,projectStages,type ProjectTicket,type Recipe} from '../shared/project-ci.ts'
import {projectServer} from './project-server.ts'
import {installation,repo} from './github-provider.ts'
import {suite,step} from './runtime.ts'

suite(Effect.scoped(Effect.gen(function*(){
  const projectCount=process.argv.includes('--burst')?103:10
  const server=yield* projectServer(true,projectCount+4)
  const {ci,ciDelivery,origin,request,register,admin,catalog,send,post,production,privateFields}=server
  const projectId='gh-1'
  const read={kind:'inspect',projectId,directory:''}
  const claim=(deployer=true)=>send({kind:'claim',deployer})
  const first=yield* catalog()
  assert.ok(first.ci?.available&&!first.ci.connected&&!first.ci.configured&&!first.ci.runner)
  assert.equal((yield* request('ci',read,false)).status,401)
  assert.equal((yield* request('ci',{kind:'claim'})).status,400)
  assert.equal((yield* request('ci/checkout',{})).status,404)
  yield* post({...read,projectId:'local-branchline'},400)
  yield* post({...read,projectId:'gh-333'},409)
  yield* post(read,409)
  yield* post({...read,directory:'../escape'},400)
  yield* claim()
  const bad=yield* register(true)
  ci.owner={...ci.owner,id:77}
  assert.equal((yield* bad.callback()).status,403)
  ci.owner={...ci.owner,id:101}
  const write=yield* register(true)
  ci.permissions.contents='write'
  assert.equal((yield* write.callback()).status,403)
  ci.permissions.contents='read'
  const app=yield* register(true)
  assert.deepEqual(app.target.default_events,['push'])
  assert.deepEqual(app.target.default_permissions,{contents:'read',metadata:'read'})
  assert.equal(app.target.public,false)
  assert.equal(app.target.hook_attributes.url,origin+'/github/ci/webhook')
  assert.equal((yield* app.callback('')).status,403)
  const success=yield* app.callback()
  assert.equal(success.status,303)
  assert.equal(success.headers.get('location'),'https://github.com/apps/branchline-ci-sample/installations/new?state=gh-1')
  assert.equal((yield* app.callback()).status,403)
  const installed=yield* step(signal=>fetch(origin+'/github/ci/installed?state=gh-1',{signal,redirect:'manual'}))
  assert.equal(installed.headers.get('location'),'/project?project=gh-1&tab=runs&setup=ci')
  const finish=(cookie='')=>step(signal=>fetch(origin+'/github/ci/installed',{signal,redirect:'manual',headers:{Cookie:cookie}}))
  assert.equal((yield* finish()).headers.get('location'),'/projects')
  assert.equal((yield* finish(success.headers.get('set-cookie')!.split(';')[0])).headers.get('location'),
    '/project?project=gh-1&tab=runs&setup=ci')
  assert.equal((yield* claim()).status,'idle')
  ci.installed=false
  const see=Effect.fn('test.inspect')(function*(path=''){
    return yield* S.decodeUnknownEffect(inspection,strict)(yield* post({...read,directory:path}))
  })
  assert.match((yield* see()).installUrl!,/installations\/new\?state=gh-1$/)
  ci.installed=true
  ci.selection='all'
  assert.equal((yield* see()).installUrl,'https://github.com/settings/installations/786')
  ci.selection='selected'
  ci.repos=[2]
  assert.equal((yield* see()).selected,null)
  assert.equal(ci.issues,0)
  ci.repos=[1,2]
  ci.repository=2
  yield* post(read,409)
  ci.repository=0
  ci.wrongScope=true
  yield* post(read,422)
  ci.omitRepositories=true
  yield* post(read,422)
  ci.wrongScope=false
  assert.ok((yield* see()).selected)
  ci.omitRepositories=false
  ci.permissions.checks='write'
  yield* post(read,422)
  delete ci.permissions.checks
  yield* post({...read,directory:'missing'},422)
  assert.equal((yield* see('apps/site')).selected?.suggestion.install,'npm ci')
  const data=(yield* see()).selected!
  assert.equal(data.suggestion.install,'corepack pnpm install --frozen-lockfile')
  assert.equal(data.suggestion.test,'corepack pnpm run test:ci')
  assert.equal(ci.grants.size,0)
  assert.equal(ci.revoked,ci.issues)
  const checks:Recipe={directory:'',test:'npm test',build:'npm run build',install:'npm ci',onPush:false,deploy:'off',output:''}
  const enable={kind:'enable',projectId,revision:null,recipe:checks,sha:data.sha,branch:'main',installation:ci.installation,publish:null}
  yield* post({...enable,sha:'0'.repeat(40)},409)
  yield* post({...enable,branch:'feature'},409)
  yield* post({...enable,remote:'https://other.example'},400)
  yield* post({...enable,recipe:{...checks,test:''}},400)
  const decoded=S.decodeUnknownSync(changeResult,strict)
  const queued=decoded(yield* post(enable,202))
  assert.equal(queued.attempt,1)
  yield* post(enable,409)
  const current=yield* catalog()
  assert.equal(current.pipeline?.latest?.state,'queued')
  const revision=current.ci!.configured!.revision
  const manual={kind:'run',projectId,revision}
  assert.equal(decoded(yield* post(manual,202)).runId,queued.runId)
  const attempts=yield* Effect.forEach([0,1,2],()=>claim(),{concurrency:3})
  const wins=attempts.filter(result=>result.status==='claimed')
  assert.equal(wins.length,1)
  const firstRun=wins[0].ticket!
  assert.equal(firstRun.id,queued.runId)
  const artifact='7'.repeat(64)
  const promote=(id:string)=>send({kind:'promote',id,artifact})
  const stepJob=(id:string,i:number,state:Job['state'])=>send({kind:'step',id,job:{
    name:projectStages('static')[i],state,duration:state==='running'?null:1,steps:[],
    ...(state==='failed'?{detail:'Required test failed.'}:{})}})
  const confirm=Effect.fn('test.jobs')(function*(run:ProjectTicket,fail=-1,deliverStop=true){
    for(let i=0;i<6;i++){
      assert.equal((yield* stepJob(run.id,i,'running')).status,'ok')
      if(i===0){
        assert.equal((yield* stepJob(run.id,0,'passed')).status,'rejected')
        const contenders=yield* Effect.forEach([1,2],()=>send({kind:'checkout',id:run.id}),{concurrency:2})
        assert.equal(contenders.filter(r=>r.status==='ok').length,1)
        const grant=contenders.find(r=>r.credential)!
        assert.equal((yield* send({kind:'checkout',id:run.id})).status,'rejected')
        assert.ok(grant.credential&&ci.grants.get(grant.credential)===Number(run.projectId.slice(3)))
        yield* step(signal=>fetch(server.settings.origin+'/installation/token',{method:'DELETE',signal,
          headers:{Authorization:'Bearer '+grant.credential}}))
      }
      assert.equal((yield* stepJob(run.id,i,i===fail?'failed':'passed')).status,'ok')
      if(i===fail){
        if(deliverStop)yield* send({kind:'stop',id:run.id,reason:'Required test failed.'})
        return
      }
    }
  })
  const id=firstRun.id
  assert.equal((yield* stepJob(id,3,'running')).status,'rejected')
  assert.equal((yield* stepJob(id,0,'passed')).status,'rejected')
  assert.equal((yield* send({kind:'checkout',id})).status,'rejected')
  assert.equal((yield* promote(id)).status,'rejected')
  assert.equal((yield* production({kind:'stop',id,reason:'Wrong queue'})).status,'rejected')
  const self=yield* production({kind:'claim',source:{id:'branchline-source',sha:'b'.repeat(40)}})
  assert.equal(self.status,'claimed')
  assert.equal((yield* send({kind:'stop',id:self.ticket!.id,reason:'Wrong queue'})).status,'rejected')
  yield* production({kind:'stop',id:self.ticket!.id,reason:'Test complete'})
  // A controller can disappear after the builder reported its failed job.
  // The next poll must release the slot without a second terminal message.
  yield* confirm(firstRun,2,false)
  assert.equal((yield* claim()).status,'idle')
  assert.equal((yield* send({kind:'lease',id})).status,'rejected')
  assert.equal((yield* send({kind:'stop',id,reason:'Late stop.'})).status,'rejected')
  const failed=checkArchive(yield* admin(origin,'/admin/export')).runs.find(r=>r.id===id)!
  assert.equal(failed.state,'failed')
  assert.equal(failed.jobs?.[2].detail,'Required test failed.')
  assert.deepEqual(failed.jobs?.map(job=>job.state),['passed','passed','failed','skipped','skipped','skipped'])
  assert.equal((yield* promote(id)).status,'rejected')
  assert.equal((yield* catalog()).pipeline?.latest?.state,'failed')
  const retry=decoded(yield* post({...manual,retryOf:id},202))
  assert.equal(retry.attempt,2)
  const second=(yield* claim()).ticket!
  assert.equal(second.id,retry.runId)
  yield* confirm(second)
  assert.equal((yield* promote(second.id)).status,'rejected')
  assert.equal((yield* send({kind:'pass',id:second.id})).status,'ok')
  assert.equal((yield* catalog()).pipeline?.latest?.state,'passed')
  assert.equal((yield* catalog()).pipeline?.live,null)
  assert.equal(decoded(yield* post({...manual,retryOf:id},202)).runId,retry.runId)
  const readRun=Effect.fn('test.readRun')(function*(id:string){
    const snapshot=checkArchive(yield* admin(origin,'/admin/export'))
    assert.ok(!JSON.stringify(snapshot).includes('YQ=='),'sealed output leaked into export')
    return snapshot.runs.find(r=>r.id===id)!
  })
  const push=(ref='refs/heads/main',key=randomUUID(),corrupt=false,project=1,after=ref==='refs/heads/main'?ci.head:ci.feature)=>
    ciDelivery(origin,'push',{installation:{id:ci.installation},repository:repo(project),
      ref,after,deleted:false},key,corrupt)
  ci.head='c'.repeat(40)
  yield* push()
  assert.equal((yield* claim()).status,'idle')
  const release={...enable,revision,sha:ci.head,recipe:{...checks,onPush:true,deploy:'static',output:'dist'},publish:'bl-gh-1'}
  yield* post({...release,recipe:{...release.recipe,checkBranch:'main'}},409)
  for(const ref of ['*','refs/heads/agent','../feature','feat//*'])
    yield* post({...release,recipe:{...release.recipe,checkBranch:ref}},400)
  yield* post({...release,publish:null},409)
  yield* post({...release,publish:'bl-gh-2'},409)
  yield* post({...release,recipe:{...release.recipe,output:'../source'}},400)
  yield* claim(false)
  yield* post(release,503)
  yield* claim()
  yield* post({...release,recipe:{...release.recipe,checkBranch:'feature/agent'}},202)
  const firstDeploy=(yield* claim()).ticket!
  assert.equal(firstDeploy.previous,null)
  yield* confirm(firstDeploy)
  assert.equal((yield* send({kind:'pass',id:firstDeploy.id})).status,'rejected')
  ci.head='e'.repeat(40)
  assert.equal((yield* promote(firstDeploy.id)).status,'superseded')
  const building=(yield* claim()).ticket!
  assert.equal(building.sha,ci.head)
  assert.equal((yield* stepJob(building.id,0,'running')).status,'ok')
  const lease=(id:string)=>send({kind:'lease',id})
  // An old delivery is a hint. Only a fresh read of the ref may revoke a lease.
  const old=randomUUID()
  for(let n=0;n<2;n++){
    yield* push(undefined,old,false,1,firstDeploy.sha)
    assert.equal((yield* lease(building.id)).status,'ok')
  }
  ci.head='1'.repeat(40)
  assert.equal((yield* push(undefined,randomUUID(),true)).status,401)
  assert.equal((yield* lease(building.id)).status,'ok')
  ci.failRef=true
  yield* push()
  assert.equal((yield* lease(building.id)).status,'ok')
  assert.ok((yield* catalog()).ci?.configured?.error)
  ci.failRef=false
  ci.head='2'.repeat(40)
  yield* push()
  yield* push(undefined,randomUUID(),false,1,building.sha)
  assert.equal((yield* lease(building.id)).status,'superseded')
  assert.equal((yield* readRun(building.id)).state,'canceled')
  const third=(yield* claim()).ticket!
  assert.equal(third.sha,ci.head)
  assert.notEqual(third.id,building.id)
  assert.equal((yield* catalog()).ci?.configured?.error,null)
  assert.equal((yield* send({kind:'checkout',id:building.id})).status,'rejected')
  assert.equal((yield* stepJob(building.id,0,'failed')).status,'rejected')
  assert.equal((yield* send({kind:'stop',id:building.id,reason:'Late stop.'})).status,'rejected')
  assert.equal((yield* promote(building.id)).status,'rejected')
  assert.equal((yield* promote(third.id)).status,'rejected')
  yield* confirm(third)
  assert.equal((yield* promote(third.id)).status,'ok')
  assert.equal((yield* promote(third.id)).status,'rejected')
  // A reserved write still owns its receipt. A newer head must wait its turn.
  ci.head='3'.repeat(40)
  yield* push()
  assert.equal((yield* claim()).status,'idle')
  assert.equal((yield* readRun(third.id)).intent?.state,'reserved')
  const version=randomUUID(),url='https://bl-gh-1.sample.workers.dev'
  const receipt={kind:'receipt',id:third.id,receipt:{artifact,version,url}} as const
  assert.equal((yield* send(receipt)).status,'rejected')
  assert.equal((yield* send({kind:'verify',id:third.id,version})).status,'ok')
  for(const change of [{version:randomUUID()},{url:url.replace('gh-1','gh-2')},{artifact:'c'.repeat(64)}])
    assert.equal((yield* send({...receipt,receipt:{...receipt.receipt,...change}})).status,'rejected')
  assert.equal((yield* send(receipt)).status,'recorded')
  assert.equal((yield* send(receipt)).status,'recorded')
  const deployed=yield* catalog()
  assert.equal(deployed.ci?.configured?.target,url)
  assert.equal(deployed.pipeline?.live?.sha,third.sha)
  const {revision:updated}=deployed.ci!.configured!
  const follow=(yield* claim()).ticket!
  assert.equal(follow.sha,ci.head)
  assert.equal(follow.previous,version)
  yield* confirm(follow,2)
  assert.equal((yield* promote(follow.id)).status,'rejected')
  assert.equal((yield* catalog()).pipeline?.live?.sha,third.sha)
  const ref='refs/heads/feature/agent'
  const featureDelivery=randomUUID()
  yield* push(ref,featureDelivery)
  yield* push(ref,featureDelivery)
  const feature=(yield* claim()).ticket!
  assert.equal(feature.sha,ci.feature)
  assert.equal(feature.branch,'feature/agent')
  assert.equal(feature.recipe.deploy,'off')
  assert.equal(feature.previous,null)
  assert.equal(feature.recipe.output,'')
  yield* confirm(feature)
  assert.equal((yield* promote(feature.id)).status,'rejected')
  ci.feature='9'.repeat(40)
  assert.equal((yield* send({kind:'pass',id:feature.id})).status,'superseded')
  const moved=(yield* claim()).ticket!
  assert.equal(moved.sha,ci.feature)
  yield* confirm(moved)
  assert.equal((yield* send({kind:'pass',id:moved.id})).status,'ok')
  yield* push(ref)
  assert.equal((yield* claim()).status,'idle')
  assert.equal((yield* catalog()).pipeline?.live?.sha,third.sha)
  // Main takes the project slot, then checks resume on the interrupted ref.
  ci.feature='5'.repeat(40)
  yield* push(ref)
  const interrupted=(yield* claim()).ticket!
  assert.equal(interrupted.sha,ci.feature)
  yield* push(undefined,randomUUID(),false,1,third.sha)
  assert.equal((yield* lease(interrupted.id)).status,'ok')
  ci.head='7'.repeat(40)
  yield* push()
  const main=(yield* claim()).ticket!
  assert.equal(main.branch,'main')
  assert.equal(main.sha,ci.head)
  assert.equal((yield* readRun(interrupted.id)).state,'canceled')
  assert.equal((yield* lease(interrupted.id)).status,'superseded')
  assert.equal((yield* send({kind:'pass',id:interrupted.id})).status,'rejected')
  assert.equal((yield* lease(main.id)).status,'ok')
  yield* confirm(main,2)
  // Retrying the same main commit also takes priority over resumed checks.
  const beforeRetry=(yield* claim()).ticket!
  assert.equal(beforeRetry.branch,interrupted.branch)
  const retryMain={kind:'run',projectId,revision:updated,retryOf:main.id}
  const requested=decoded(yield* post(retryMain,202))
  assert.notEqual(requested.runId,beforeRetry.id)
  assert.equal(requested.attempt,2)
  assert.deepEqual(decoded(yield* post(retryMain,202)),requested)
  assert.equal((yield* lease(beforeRetry.id)).status,'superseded')
  assert.equal((yield* send({kind:'pass',id:beforeRetry.id})).status,'rejected')
  const retried=(yield* claim()).ticket!
  assert.equal(retried.id,requested.runId)
  assert.equal(retried.branch,main.branch)
  assert.equal(retried.sha,main.sha)
  assert.equal((yield* readRun(retried.id)).retryOf,main.id)
  yield* confirm(retried,2)
  const recheck=(yield* claim()).ticket!
  assert.notEqual(recheck.id,beforeRetry.id)
  assert.equal(recheck.branch,interrupted.branch)
  assert.equal(recheck.sha,ci.feature)
  assert.equal(recheck.recipe.deploy,'off')
  yield* confirm(recheck)
  assert.equal((yield* send({kind:'pass',id:recheck.id})).status,'ok')
  assert.equal((yield* claim()).status,'idle')
  ci.head='d'.repeat(40)
  assert.equal((yield* push(undefined,randomUUID(),true)).status,401)
  yield* push('refs/heads/feat')
  yield* push(undefined,randomUUID(),false,2)
  assert.equal((yield* claim()).status,'idle')
  const delivery=randomUUID()
  ci.failRef=true
  yield* push(undefined,delivery)
  assert.equal((yield* claim()).status,'idle')
  assert.ok((yield* catalog()).ci?.configured?.error)
  ci.failRef=false
  yield* push()
  const next=(yield* claim()).ticket!
  assert.equal(next.previous,version)
  assert.equal(next.sha,ci.head)
  const count=ci.issues
  yield* push(undefined,delivery)
  assert.equal((yield* claim()).status,'idle')
  assert.equal(ci.issues,count)
  yield* post({kind:'pause',projectId,revision:updated})
  assert.equal((yield* catalog()).pipeline?.latest?.state,'canceled')
  assert.equal((yield* promote(next.id)).status,'rejected')
  yield* post({kind:'run',projectId,revision:updated},409)
  yield* push()
  assert.equal((yield* claim()).status,'idle')
  const paused=yield* catalog()
  assert.equal(paused.ci?.configured?.enabled,false)
  yield* post({...release,revision:paused.ci?.configured?.revision,sha:ci.head},202)
  yield* ciDelivery(origin,'installation_repositories',{installation:{...installation,id:ci.installation,app_id:765},
    action:'removed',repositories_removed:[repo(1)]})
  assert.equal((yield* catalog()).ci?.configured?.enabled,false)
  assert.equal((yield* claim()).status,'idle')
  const backup=checkArchive(yield* admin(origin,'/admin/export'))
  privateFields(backup)
  assert.equal(backup.releases?.length,1)
  assert.ok(backup.runs.some(r=>r.source==='branchline'&&r.state==='passed'&&r.jobs?.length===8))
  assert.ok(backup.imported?.runs.every(r=>r.source==='github'))
  assert.equal(ci.grants.size,0)
  assert.ok(!JSON.stringify(backup).includes('ciApp'))
  for(const scenario of ['mismatch','fail','pass','deploy'] as const){
    const id='gh-2',deploy=scenario==='deploy'
    const recipe={...checks,directory:'apps/site',deploy:deploy?'static':'off',output:deploy?'dist':''}
    const revision=(yield* catalog(id)).ci?.configured?.revision??null
    const scheduled=decoded(yield* post({...enable,projectId:id,revision,sha:ci.head,recipe,publish:deploy?'bl-gh-2':null},202))
    const calls=yield* server.tick(scheduled.runId!,scenario)
    const expected=['clone','rev-parse','checkout','realpath','npm ci','npm test','npm run build',
      'scripts/runner/project-pack.ts','scripts/runner/project-pack.ts','scripts/runner/project-deploy.ts']
    assert.deepEqual(calls,expected.slice(0,{mismatch:2,fail:6,pass:7,deploy:10}[scenario]))
    const {pipeline}=yield* catalog(id)
    assert.equal(pipeline?.latest?.state,scenario==='mismatch'||scenario==='fail'?'failed':'passed')
    assert.equal(pipeline?.live?.sha,deploy?ci.head:undefined)
    assert.equal(ci.grants.size,0)
  }
  const archive=checkArchive(yield* admin(origin,'/admin/export'))
  privateFields(archive)
  assert.ok(!JSON.stringify(archive).includes('never-save-this'))
  assert.equal(archive.releases?.length,2)
  // End-to-end reviewed releases. Only container process I/O and the public
  // providers are substituted. Reboot workerd across the durable boundaries.
  const hold=Effect.fn('test.review')(function*(reuse=false,onPush=false){
    const id='gh-2'
    const recipe={...checks,directory:'apps/site',deploy:'static',review:true,reuse,onPush,output:'dist'}
    const revision=(yield* catalog(id)).ci!.configured!.revision
    const {runId}=decoded(yield* post({...enable,projectId:id,revision,sha:ci.head,recipe,publish:'bl-gh-2'},202))
    const calls=yield* server.tick(runId!,'hold')
    assert.equal(calls.at(-1),'scripts/runner/project-pack.ts')
    assert.equal(calls.length,9)
    const run=yield* readRun(runId!)
    assert.equal(run.state,'queued')
    assert.equal(run.review?.state,'waiting')
    assert.equal(run.review.bytes,1)
    assert.equal(run.review.files,1)
    assert.equal(run.intent,undefined)
    assert.equal((yield* claim()).status,'idle')
    assert.equal((yield* promote(run.id)).status,'rejected')
    return {kind:'decide',id:run.id,projectId:id,review:run.review.id,artifact:run.review.artifact,
      revision:run.fingerprint!,decision:'approve'}
  })
  const denied=yield* hold()
  assert.equal((yield* request('ci',denied,false)).status,401)
  yield* post({...denied,review:randomUUID()},409)
  yield* post({...denied,artifact:'0'.repeat(64)},409)
  yield* post({...denied,decision:'reject'},202)
  yield* post(denied,409)
  assert.equal((yield* readRun(denied.id)).review?.state,'rejected')
  const stale=yield* hold()
  ci.head='f'.repeat(40)
  yield* post(stale,409)
  assert.equal((yield* readRun(stale.id)).review?.state,'superseded')
  const approvedBeforePush=yield* hold(false,true)
  yield* post(approvedBeforePush,202)
  ci.head='6'.repeat(40)
  yield* push(undefined,randomUUID(),false,2)
  const replacement=yield* send({kind:'claim',deployer:true,policy:'1'.repeat(64)})
  assert.equal(replacement.ticket?.sha,ci.head)
  assert.equal(replacement.bundle,undefined)
  assert.equal((yield* readRun(approvedBeforePush.id)).review?.state,'superseded')
  assert.equal((yield* promote(approvedBeforePush.id)).status,'rejected')
  yield* send({kind:'stop',id:replacement.ticket!.id,reason:'New build requires its own approval.'})
  const expired=yield* hold()
  yield* server.alter(expired.id,'expire')
  yield* post(expired,409)
  assert.equal((yield* readRun(expired.id)).review?.state,'expired')
  const missing=yield* hold()
  yield* post(missing,202)
  yield* server.alter(missing.id,'remove')
  assert.equal((yield* send({kind:'claim',deployer:true,policy:'1'.repeat(64)})).status,'idle')
  assert.equal((yield* readRun(missing.id)).state,'canceled')
  const changed=yield* hold()
  yield* post(changed,202)
  assert.equal((yield* send({kind:'claim',deployer:true,policy:'3'.repeat(64)})).status,'idle')
  assert.equal((yield* readRun(changed.id)).review?.state,'superseded')
  const approved=yield* hold()
  yield* server.reboot()
  yield* post(approved,202)
  yield* post(approved,409)
  yield* server.reboot()
  assert.deepEqual(yield* server.tick(approved.id,'approved'),['scripts/runner/project-deploy.ts'])
  const verified=yield* readRun(approved.id)
  assert.equal(verified.state,'passed')
  assert.equal(verified.review?.actor,'sample')
  assert.equal(verified.review?.state,'consumed')
  assert.equal(verified.artifact,approved.artifact)
  assert.equal(verified.intent?.state,'verified')
  const lost=yield* hold()
  yield* post(lost,202)
  assert.deepEqual(yield* server.tick(lost.id,'lost'),['scripts/runner/project-deploy.ts'])
  assert.equal((yield* readRun(lost.id)).intent?.state,'reconciling')
  yield* server.reboot()
  for(let i=0;i<3;i++)assert.deepEqual(yield* server.tick(lost.id,'wrong'),[])
  assert.equal((yield* readRun(lost.id)).intent?.state,'unknown')
  yield* post({kind:'run',revision:lost.revision,projectId:lost.projectId,retryOf:lost.id},409)
  yield* post({kind:'reconcile',id:lost.id,projectId:lost.projectId},202)
  assert.deepEqual(yield* server.tick(lost.id,'readback'),[])
  assert.equal((yield* readRun(lost.id)).state,'passed')
  assert.equal((yield* readRun(lost.id)).intent?.state,'verified')
  assert.equal((yield* promote(lost.id)).status,'rejected')
  for(const fault of ['none','remove','corrupt','expired','policy','disabled']){
    const original=yield* hold(fault!=='disabled')
    yield* post(original,202)
    const selected=yield* send({kind:'claim',deployer:true,policy:'1'.repeat(64)})
    assert.equal(selected.bundle?.artifact,original.artifact)
    yield* send({kind:'stop',id:original.id,reason:'Deployer unavailable before applying.'})
    if(fault==='remove'||fault==='corrupt')yield* server.alter(original.id,fault)
    if(fault==='expired')yield* server.alter(original.id,'expire')
    const retry=decoded(yield* post({kind:'run',retryOf:original.id,revision:original.revision,projectId:'gh-2'},202))
    assert.equal(retry.attempt,2)
    if(fault==='policy'){
      const fresh=yield* send({kind:'claim',deployer:true,policy:'3'.repeat(64)})
      assert.equal(fresh.restore,undefined)
      assert.equal((yield* readRun(fresh.ticket!.id)).restore?.result,'inputs changed')
      yield* send({kind:'stop',id:fresh.ticket!.id,reason:'Policy change fixture'})
      continue
    }
    const calls=yield* server.tick(retry.runId!,'hold')
    const outcome=yield* readRun(retry.runId!)
    assert.equal(outcome.review?.state,'waiting')
    assert.notEqual(outcome.review?.id,original.review)
    assert.equal(outcome.review?.actor,undefined)
    assert.equal(outcome.review?.artifact,original.artifact)
    assert.equal(calls.length,fault==='none'?6:9,fault)
    assert.equal(calls.includes('npm test'),true)
    assert.equal(calls.includes('npm run build'),fault!=='none')
    const saved=outcome.jobs!.filter(j=>j.reused)
    assert.deepEqual(saved.map(j=>j.name),fault==='none'?['Build','Verify output']:[])
    if(fault==='none'){
      assert.equal(outcome.restore?.bytes,1)
      assert.equal(outcome.restore?.result,'restored')
      assert.equal(outcome.review?.producer,original.id)
      assert.ok(saved.every(j=>j.producer===original.id&&!j.timing))
    }
    yield* post(original,409)
    yield* post({...original,id:outcome.id,review:outcome.review!.id,decision:'reject'},202)
  }
  console.log('Retry restoration, fresh approval and missing, expired, changed or corrupt outputs passed.')
  const movedTarget=yield* hold()
  yield* server.alter(movedTarget.id,'retarget')
  yield* post(movedTarget,409)
  assert.equal((yield* readRun(movedTarget.id)).state,'canceled')
  console.log('Approval binding, expiry, reboots, missing bytes, claim drift and read-only delivery recovery passed.')
  const limited='gh-'+(projectCount+3),quiet='gh-'+(projectCount+4)
  ci.repos=[projectCount+3,projectCount+4]
  const cap={...enable,sha:ci.head,projectId:limited,recipe:{...checks,dailyMinutes:16}}
  for(const dailyMinutes of [0,15,16.1,1441])yield* post({...cap,recipe:{...cap.recipe,dailyMinutes}},400)
  const capped=decoded(yield* post(cap,202))
  assert.ok(capped.runId)
  const booked=yield* Effect.forEach([1,2,3],()=>claim(),{concurrency:3})
  assert.deepEqual(booked.flatMap(b=>b.ticket?[b.ticket.id]:[]),[capped.runId])
  const ledger=Effect.fn('test.minutes')(function*(){return (yield* catalog(limited)).ci!.capacity!})
  assert.equal((yield* ledger()).reservedSeconds,960)
  yield* server.reboot()
  assert.equal((yield* ledger()).reservedSeconds,960)
  yield* send({kind:'stop',id:capped.runId,reason:'Reservation test.'})
  const usage=yield* ledger()
  assert.equal(usage.reservedSeconds,0)
  assert.ok(usage.usedSeconds>=1&&usage.usedSeconds<=960)
  assert.equal(usage.starts,1)
  const rev=(yield* catalog(limited)).ci!.configured!.revision
  const delayed=decoded(yield* post({kind:'run',revision:rev,projectId:limited},202))
  assert.ok(delayed.runId)
  assert.equal((yield* ledger()).held,true)
  yield* server.reboot()
  assert.equal((yield* claim()).status,'idle')
  yield* post({...enable,projectId:quiet,sha:ci.head},202)
  const bypass=(yield* claim()).ticket!
  assert.equal(bypass.projectId,quiet)
  const heldQueue=yield* ledger()
  assert.equal(heldQueue.active,1)
  assert.equal(heldQueue.projectWaiting,1)
  assert.ok(heldQueue.projectOldestMs>0&&heldQueue.projectOldestMs<=heldQueue.oldestMs)
  assert.equal((yield* catalog(quiet)).ci!.capacity!.projectWaiting,0)
  yield* send({kind:'stop',id:bypass.id,reason:'Quiet project ran first.'})
  assert.equal((yield* ledger()).starts,1)
  yield* server.alter(delayed.runId,'roll-day')
  const resumed=(yield* claim()).ticket!
  assert.equal(resumed.id,delayed.runId)
  assert.equal((yield* ledger()).starts,1)
  yield* post({kind:'pause',revision:rev,projectId:limited},200)
  assert.equal((yield* ledger()).usedSeconds,960)
  assert.equal((yield* ledger()).reservedSeconds,0)
  assert.equal((yield* send({kind:'stop',id:resumed.id,reason:'Late report.'})).status,'rejected')
  console.log('Concurrent reservations, restart, budget bypass for a quiet project, midnight reset and cancellation passed.')
  // Exercise the private RPC while another GitHub build owns the only slot.
  // Two distinct pushes and a redelivery per project must produce one run each.
  const projects=Array.from({length:projectCount},(_,i)=>i+3)
  ci.repos=[...projects,projectCount+4]
  const stop=(id:string)=>send({kind:'stop',id,reason:'End of the queue fixture.'})
  for(const id of projects){
    const projectId='gh-'+id
    yield* post({...enable,projectId,sha:ci.head,recipe:{...checks,onPush:true}},202)
    const started=(yield* claim()).ticket!
    assert.equal(started.projectId,projectId)
    yield* stop(started.id)
  }
  yield* post({kind:'run',projectId:quiet,revision:bypass.revision},202)
  const held=(yield* claim()).ticket!
  assert.equal(held.projectId,quiet)
  ci.head='b'.repeat(40)
  yield* push(undefined,randomUUID(),false,projects[0])
  assert.equal((yield* claim()).status,'idle')
  const waiting=(yield* catalog('gh-'+projects[0])).pipeline!.latest!
  assert.equal(waiting.state,'queued')
  assert.equal(waiting.sha,ci.head)
  const before=ci.issues
  ci.head='8'.repeat(40)
  const burst=projects.flatMap(id=>{
    const key=randomUUID()
    return [key,key,randomUUID()].map(key=>push(undefined,key,false,id))
  })
  if(projectCount>10)for(let i=0;i<50;i++)burst.push(push(undefined,randomUUID(),false,projects[0]))
  const times:number[]=[]
  yield* Effect.forEach(burst,event=>Effect.gen(function*(){
    const start=performance.now()
    const r=yield* event
    assert.equal(r.status,202)
    yield* step(()=>r.text())
    times.push(performance.now()-start)
  }),{concurrency:5,discard:true})
  const ticks=Math.ceil(projects.length/8)
  for(let i=1;i<=ticks;i++){
    assert.equal((yield* claim()).status,'idle')
    assert.equal(ci.issues-before,Math.min(8*i,projects.length))
  }
  assert.equal((yield* readRun(waiting.ref.id)).state,'canceled')
  assert.equal((yield* stop(held.id)).status,'ok')
  const pending=new Set(projects.map(id=>'gh-'+id))
  const depth=(yield* catalog('gh-'+projects[1])).ci!.capacity!
  assert.equal(depth.waiting,projectCount)
  assert.ok(depth.oldestMs>=0&&depth.active===0)
  for(const _ of projects){
    const ticket=(yield* claim()).ticket!
    assert.equal(ticket.sha,ci.head)
    assert.ok(pending.delete(ticket.projectId))
    yield* stop(ticket.id)
  }
  assert.equal((yield* claim()).status,'idle')
  assert.equal(ci.issues-before,projects.length)
  assert.equal(ci.grants.size,0)
  const p95=Math.round(times.sort((a,b)=>a-b)[Math.floor(times.length*.95)])
  console.log(burst.length,'signed deliveries across',projectCount,'projects coalesced with a busy build slot.',
    'Loopback p95',p95+'ms.','Waiting',depth.waiting,'oldest',depth.oldestMs+'ms.')
  console.log('Private GitHub CI enrollment, access scope, signed pushes, lease isolation, retry, pause and Alchemy receipts passed.')
})))
