import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {randomUUID} from 'node:crypto'
import {strict as assert} from 'node:assert'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtemp,rm} from 'node:fs/promises'
import {appRegistration,githubConnection,type GithubConnection} from '../shared/connection.ts'
import {checkArchive,strict,type Dashboard} from '../shared/model.ts'
import {githubProvider,installation,repo,events} from './github-provider.ts'
import {localServer} from './local-server.ts'
import {suite,step,rejects} from './runtime.ts'

type Server=Effect.Success<ReturnType<typeof localServer>>
const status=(server:Server)=>server.request('github?version=2').pipe(Effect.flatMap(r=>step(()=>r.json())),
  Effect.flatMap(S.decodeUnknownEffect(githubConnection,strict)))
const read=(server:Server)=>server.request('workspace').pipe(Effect.flatMap(r=>step(()=>r.json() as Promise<Dashboard>)))
const until=Effect.fn('test.until')(function*(server:Server,predicate:(state:GithubConnection)=>boolean,limit=140){
  for(let n=0;;n++){
    const state=yield* status(server)
    if(predicate(state))return state
    if(n>=limit)return yield* Effect.fail(Error('Expected cloud sync state, received '+JSON.stringify(state)))
    yield* Effect.sleep(100)
  }
})
const idle=(s:Server)=>until(s,current=>current.pending===0&&current.parked===0)

suite(Effect.scoped(Effect.gen(function*(){
  const profile=yield* Effect.acquireRelease(step(()=>mkdtemp(join(tmpdir(),'branchline-github-'))),
    dir=>step(()=>rm(dir,{recursive:true,force:true,maxRetries:3})).pipe(Effect.orDie))
  const {settings,calls,state,deliver,privateFields}=yield* githubProvider()
  const worker=()=>localServer(profile,join(profile,'state'),{...settings,personal:'cli'})
  const hint={installation:{id:installation.id},repository:repo(1),body:'should-never-persist'}
  yield* Effect.scoped(Effect.gen(function*(){
    const server=yield* worker()
    const {origin,request,post,login,admin}=server
    assert.equal((yield* request('github/register',{owner:'sample'})).status,401)
    yield* login()
    assert.equal((yield* status(server)).phase,'setup')
    assert.equal((yield* admin(origin,'/admin/status')).git,'disabled')
    assert.equal((yield* request('ci',{})).status,409)
    assert.equal((yield* request('auth/setup',{code:'a'.repeat(64)},false)).status,403)
    assert.equal((yield* request('sync',{})).status,409)
    assert.equal((yield* request('github/register',{owner:'org/group'})).status,400)
    const setup=yield* request('github/register',{owner:'sample'})
    assert.equal(setup.status,200)
    const cookie=setup.headers.get('set-cookie')!
    assert.match(cookie,/HttpOnly.*SameSite=Lax/)
    const body=yield* S.decodeUnknownEffect(appRegistration,strict)(yield* step(()=>setup.json()))
    const manifest=JSON.parse(body.manifest)
    assert.equal(manifest.public,false)
    assert.equal(manifest.hook_attributes.url,origin+'/github/webhook')
    assert.equal(manifest.request_oauth_on_install,false)
    assert.deepEqual(manifest.default_permissions,installation.permissions)
    assert.deepEqual(manifest.default_events,events)
    const callback=(state:string,c:string)=>step(signal=>fetch(origin+'/github/callback?code=temporary-code&state='+state,
      {signal,headers:{Cookie:c},redirect:'manual'}))
    const nonce=cookie.split(';')[0]
    assert.equal((yield* callback(body.state,'')).status,403)
    assert.equal((yield* callback('x'.repeat(43),nonce)).status,403)
    assert.equal(calls.conversions,0)
    const result=yield* callback(body.state,nonce)
    assert.equal(result.status,303)
    assert.equal(result.headers.get('Location'),'https://github.com/apps/branchline-test/installations/new')
    assert.equal((yield* callback(body.state,nonce)).status,403)
    assert.equal(calls.conversions,1)
    assert.equal((yield* status(server)).phase,'registered')
    assert.equal((yield* request('github/register',{owner:'sample'})).status,409)
    yield* step(signal=>fetch(origin+'/github/installed?installation_id=123',{signal,redirect:'manual'}))
    assert.equal((yield* status(server)).installed,null)
    const bad=yield* deliver(origin,'installation',{installation},randomUUID(),true)
    assert.equal(bad.status,401)
    // Omit Content-Length and stream beyond the supported envelope. Check
    // that the body limit applies before any parsing or signature work.
    const chunk=new Uint8Array(1024*1024)
    let sentChunks=0
    const large=yield* step(signal=>fetch(origin+'/github/webhook',{
      signal,method:'POST',duplex:'half',headers:{'Content-Type':'application/json',
        'X-Hub-Signature-256':'sha256='+'0'.repeat(64),'X-GitHub-Delivery':randomUUID(),'X-GitHub-Event':'issues'},
      body:new ReadableStream({pull(controller){
        if(sentChunks++<26)controller.enqueue(chunk)
        else controller.close()
      }})
    } as RequestInit&{duplex:'half'}))
    assert.equal(large.status,413)
    const wrong=yield* deliver(origin,'installation',{installation:{...installation,account:{id:999}}})
    assert.deepEqual(yield* step(()=>wrong.json()),{accepted:false})
    assert.equal((yield* status(server)).delivered,0)
    const id=randomUUID()
    const send=()=>deliver(origin,'installation',{installation,action:'created'},id)
    const first=yield* send()
    assert.equal(first.status,202)
    assert.deepEqual(yield* step(()=>first.json()),{accepted:true,duplicate:false})
    const duplicate=yield* send()
    assert.deepEqual(yield* step(()=>duplicate.json()),{accepted:true,duplicate:true})
    const ready=yield* idle(server)
    assert.equal(ready.installed,678)
    assert.equal(ready.delivered,1)
    assert.equal(ready.duplicates,1)
    assert.ok(ready.lastSweep)
    const initial=yield* read(server)
    assert.equal(initial.projects.filter(p=>p.source==='github').length,2)
    assert.equal(initial.pulls.length,2)
    assert.equal(initial.pulls[0].checks,'failed')
    assert.equal(initial.pulls[0].baseSha,state.baseOid)
    assert.deepEqual(initial.pulls[0].failedChecks,['Checks'])
    assert.equal(calls.checks,2)
    assert.equal(calls.status,2)
    assert.equal(initial.deployments.length,2)
    assert.equal(initial.runs[0].jobs?.[0].name,'Type check')
    assert.equal(initial.issues[0].title,'First issue 1')
    assert.equal(calls.tokens,1)
    console.log('Private registration, CSRF binding, installation JWT, scoped grants, initial sync and webhook signatures passed.')
    yield* rejects(admin(origin,'/admin/import',initial),/409/)
    yield* rejects(admin(origin,'/admin/refresh/start'),/409/)
    const ignore=yield* deliver(origin,'issues',{...hint,installation:{id:9999}})
    assert.deepEqual(yield* step(()=>ignore.json()),{accepted:false})
    const count=calls.graph
    state.title='Changed'
    yield* Effect.forEach([1,2,3],()=>deliver(origin,'issues',hint),{concurrency:3})
    yield* idle(server)
    const after=yield* read(server)
    assert.equal(after.issues.find(row=>row.projectId==='gh-1')?.title,'Changed 1')
    assert.equal(after.issues.find(row=>row.projectId==='gh-2')?.title,'First issue 2')
    assert.equal(calls.graph,count+1)
    assert.equal(calls.runs,2)
    assert.equal(calls.checks,2,'issue activity re-read unrelated PR checks')
    const clock=(yield* status(server)).lastApplied
    assert.equal(clock?.event,'issues')
    assert.ok(clock!.ms>0&&Date.parse(clock!.at)<=Date.now()+1000)
    const legacy=yield* request('github')
    const publicStatus=yield* step(()=>legacy.json() as Promise<GithubConnection>)
    assert.equal(Object.hasOwn(publicStatus,'lastApplied'),false)
    state.partialChecks=true
    state.success=true
    yield* deliver(origin,'check_run',hint)
    yield* idle(server)
    assert.equal((yield* read(server)).pulls.find(p=>p.projectId==='gh-1')?.checks,'unknown')
    state.partialChecks=false
    yield* deliver(origin,'status',hint)
    yield* idle(server)
    assert.equal((yield* read(server)).pulls.find(p=>p.projectId==='gh-1')?.checks,'passed')
    state.hold=true
    state.title='Stale'
    yield* deliver(origin,'workflow_run',hint)
    yield* until(server,()=>calls.graph>=count+4)
    state.title='Fresh'
    yield* deliver(origin,'issues',hint)
    state.hold=false
    state.release()
    yield* idle(server)
    assert.equal((yield* read(server)).issues.find(row=>row.projectId==='gh-1')?.title,'Fresh 1')
    assert.equal(calls.jobs,2)
    assert.equal(calls.tokens,1)
    yield* post('pin',{id:'gh-2',pinned:true})
    state.ids=[1]
    state.partial=true
    yield* deliver(origin,'installation_repositories',{action:'removed',installation})
    yield* until(server,s=>s.error==='Incomplete project list')
    assert.equal((yield* read(server)).issues.length,2)
    state.partial=false
    state.foreign=true
    yield* deliver(origin,'installation_repositories',{action:'removed',installation})
    yield* until(server,s=>s.error==='Project identity')
    assert.equal((yield* read(server)).issues.length,2)
    state.foreign=false
    yield* deliver(origin,'installation_repositories',{action:'removed',installation})
    yield* idle(server)
    const archive=checkArchive(yield* admin(origin,'/admin/export'))
    assert.equal(archive.imported?.projects.length,1)
    assert.equal(archive.imported?.runs.length,1)
    assert.deepEqual(archive.pins,['gh-1'])
    privateFields(archive)
    privateFields(yield* admin(origin,'/admin/status'))
    privateFields(yield* read(server))
    console.log('Burst coalescing, late reads, isolated refresh, missing or foreign projects and archive privacy passed.')
    // Two runs, including duplicate jobs, should refresh once per run with
    // no history scan and no unrelated PR check read. Keep the prior history.
    const history=calls.runs,heads=calls.checks,report=calls.jobs
    const other='9'.repeat(40)
    const wf=(id:number)=>deliver(origin,'workflow_run',{...hint,workflow_run:{id,head_sha:other}})
    const job=(id:number)=>deliver(origin,'workflow_job',{...hint,workflow_job:{run_id:id,head_sha:other}})
    state.extraRuns=[41,42]
    yield* Effect.all([wf(41),job(41),job(42)],{concurrency:3})
    yield* idle(server)
    const runs=yield* read(server)
    assert.deepEqual(runs.runs.map(r=>r.id).sort(),['run-31','run-41','run-42'])
    assert.equal(calls.runs,history)
    assert.equal(calls.checks,heads)
    assert.equal(calls.singles,2)
    assert.equal(calls.jobs,report+2)
    state.runAttempt=2
    state.success=false
    yield* deliver(origin,'workflow_run',{...hint,workflow_run:{id:41,head_sha:other,
      pull_requests:[{head:{sha:'4'.repeat(40)}}]}})
    yield* idle(server)
    const retried=yield* read(server)
    const changed=retried.runs.find(r=>r.id==='run-41')
    assert.equal(changed?.attempt,2)
    assert.equal(changed?.state,'passed')
    assert.equal(changed?.jobs?.[0].state,'passed')
    assert.equal(retried.pulls[0].checks,'failed')
    assert.equal(retried.runs.find(r=>r.id==='run-31')?.attempt,1)
    assert.equal(calls.runs,history)
    assert.equal(calls.checks,heads+1)
    state.baseOid='f'.repeat(40)
    yield* job(41)
    yield* idle(server)
    const moved=(yield* read(server)).pulls[0]
    assert.equal(moved.baseSha,state.baseOid)
    assert.equal(moved.prior?.baseSha,'2'.repeat(40))
    assert.equal(moved.prior?.head,moved.head)
    assert.equal(calls.checks,heads+2,'a moved base must refresh evidence')
    // A 404 broadens the read. A missing ID or overflow widens the whole
    // burst. A mismatched run identity never changes the visible snapshot.
    state.extraRuns=[41]
    yield* job(42)
    yield* idle(server)
    assert.deepEqual((yield* read(server)).runs.map(r=>r.id).sort(),['run-31','run-41'])
    assert.equal(calls.runs,history+1)
    const singles=calls.singles
    yield* Effect.all([wf(41),deliver(origin,'workflow_job',hint)],{concurrency:2})
    yield* idle(server)
    assert.equal(calls.singles,singles)
    assert.equal(calls.runs,history+2)
    state.extraRuns=[41,42,43,44,45]
    yield* Effect.forEach(state.extraRuns,job,{concurrency:5})
    yield* idle(server)
    assert.equal(calls.singles,singles)
    assert.equal(calls.runs,history+3)
    assert.equal((yield* read(server)).runs.length,6)
    const beforeError=yield* read(server)
    const beforeList=calls.lists
    state.wrongRun=true
    yield* wf(41)
    yield* until(server,s=>s.error==='Project identity (HTTP 409)'&&calls.lists>beforeList)
    const afterError=yield* read(server)
    assert.equal(afterError.lastImport,beforeError.lastImport)
    assert.deepEqual(afterError.runs,beforeError.runs)
    state.wrongRun=false
    state.wrongOwner=true
    yield* job(41)
    yield* until(server,s=>s.error==='Project identity (HTTP 409)')
    assert.equal((yield* read(server)).runs.length,6)
    state.wrongOwner=false
    state.extraRuns=[]
    yield* server.post('sync',{full:true})
    yield* idle(server)
    assert.deepEqual((yield* read(server)).runs.map(r=>r.id),['run-31'])
    console.log('Scoped jobs, coalesced run IDs, head reuse, re-runs, fallback scans and identity checks passed.')
    // Simulate a GitHub outage before the first byte reached the Worker.
    // The installed App's delivery index carries no content or run context.
    const sent=(yield* status(server)).delivered
    const lost={guid:randomUUID(),installation_id:installation.id,repository_id:1,event:'issues',status_code:502}
    state.failed=[lost,{...lost,guid:randomUUID(),installation_id:993},{...lost,guid:randomUUID(),status_code:202}]
    state.title='Recovered from delivery index'
    const recovered=yield* until(server,s=>s.recovery?.rechecks===1&&!s.pending)
    assert.equal(recovered.delivered,sent)
    assert.equal((yield* read(server)).issues[0].title,'Recovered from delivery index 1')
    state.deliveriesDown=true
    yield* until(server,s=>s.recovery?.error==='Delivery index (HTTP 503)')
    state.title='Real delivery while audit unavailable'
    const late=yield* deliver(origin,'issues',hint,lost.guid)
    assert.deepEqual(yield* step(()=>late.json()),{accepted:true,duplicate:false})
    yield* idle(server)
    assert.equal((yield* read(server)).issues[0].title,'Real delivery while audit unavailable 1')
    state.pushed=new Date().toISOString()
    state.title='Push without CI'
    state.deliveriesDown=false
    const checked=yield* until(server,s=>!!s.recovery?.checked&&!s.recovery.error&&!s.pending)
    assert.equal(checked.recovery?.rechecks,1)
    assert.equal((yield* read(server)).issues[0].title,'Push without CI 1')
    assert.ok(calls.audits>=3)
    console.log('Missed delivery repair, deduplication, recovery outage isolation and push-only refresh passed.')
    state.limit=true
    yield* deliver(origin,'issues',hint)
    const delayed=yield* until(server,s=>s.error==='Project metadata (HTTP 403)')
    assert.ok(delayed.retryAt&&Date.parse(delayed.retryAt)>Date.now()+1900)
    state.limit=false
    state.title='After restart'
  }))
  const server=yield* worker()
  yield* server.login()
  yield* idle(server)
  const current=yield* read(server)
  assert.equal(current.issues[0].title,'After restart 1')
  state.grants={...installation.permissions,contents:'read'}
  yield* server.post('sync',{full:true})
  yield* until(server,s=>s.error==='Installation scope (HTTP 403)')
  assert.equal((yield* read(server)).issues.length,1)
  state.grants=installation.permissions
  state.installation=false
  yield* deliver(server.origin,'installation',{action:'deleted',installation})
  assert.equal((yield* idle(server)).phase,'removed')
  const revoked=yield* read(server)
  assert.equal(revoked.issues.length,0)
  assert.equal(revoked.runs.length,0)
  assert.equal(revoked.projects.filter(p=>p.source==='github').length,0)
  state.installation=true
  yield* server.post('sync',{full:true})
  assert.equal((yield* idle(server)).phase,'connected')
  assert.equal((yield* read(server)).issues.length,1)
  console.log('Rate-limit backoff, durable redelivery after restart, permission drift, removal and reconnection passed.')
})).pipe(Effect.timeout('90 seconds')))
