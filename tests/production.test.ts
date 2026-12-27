import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {readFileSync} from 'node:fs'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {run,rejects} from './runtime.ts'
import {createEngine} from '../shared/engine.ts'
import {pipelineMessage,queuedJobs,releaseMarker} from '../shared/pipeline.ts'
import {strict} from '../shared/model.ts'
import {decodePayload} from '../scripts/runner/transfer.ts'
import {mainPush} from '../worker/push.ts'
import {finishedRollout,rolloutStatus} from '../scripts/runner/rollout.ts'
import {timeline,trackStage} from '../shared/timing.ts'

const engine=createEngine(new WebAssembly.Module(readFileSync('shared/engine.wasm')))
const id='cloud-00000000-0000-4000-8000-000000000001'
const sha='a'.repeat(40)
const artifact='f'.repeat(64)

test('only a verified current lease can promote all six required jobs',()=>{
  for(let bits=0;bits<64;bits++){
    const trusted=!!(bits&1),current=!!(bits&2),active=!!(bits&4),seen=!!(bits&8),manual=!!(bits&16),verified=!!(bits&32)
    const facts={trusted,current,active,seen,manual,verified}
    assert.equal(engine.release('claim',facts)==='build',trusted&&current&&!active&&(!seen||manual))
    for(let jobs=0;jobs<=63;jobs++){
      assert.equal(engine.release('promote',facts,jobs)==='promote',trusted&&current&&active&&verified&&jobs===63)
      assert.equal(engine.release('record',facts,jobs)==='record',trusted&&active&&verified&&jobs===63)
    }
  }
  assert.deepEqual([0,1,2,3,15,16].map(engine.receiptDelay),[500,1000,2000,4000,4000,0])
  assert.deepEqual([0,1,2,59,60].map(engine.rolloutDelay),[3000,3000,10000,10000,0])
  assert.equal(releaseMarker({id,sha}),id+':'+sha)
})

test('a runner release waits for the expected active image on the existing namespace',()=>{
  const digest='sha256:'+artifact
  const applicationId=id.slice(6)
  const target={accountId:'sample',applicationId,applicationName:'branchline-linux',version:9,maxInstances:2,
    hash:{digest},configuration:{image:'registry/branchline@sha256:'+'1'.repeat(64)},durableObjects:{namespaceId:'slots'}} as const
  const latest={...target,version:10,configuration:{image:'registry/branchline@'+digest}}
  const app={account_id:'sample',id:applicationId,name:target.applicationName,durable_objects:{namespace_id:'slots'},
    max_instances:2,version:10,configuration:latest.configuration}
  const status=(changes:object)=>rolloutStatus(target,{success:true,result:{...app,...changes}})
  assert.equal(status({}),'ready')
  assert.equal(status({active_rollout_id:'running'}),'pending')
  assert.equal(status({configuration:target.configuration}),'mismatch')
  assert.equal(status({version:8}),'invalid')
  assert.equal(status({account_id:'other'}),'invalid')
  assert.equal(status({durable_objects:{namespace_id:'new'}}),'invalid')
  assert.equal(status({max_instances:3}),'invalid')
  assert.equal(rolloutStatus(target,{success:false}),'invalid')
  assert.ok(finishedRollout(target,{...latest,image:undefined}))
  for(const other of [target,{...latest,version:9},{...latest,maxInstances:3},{...latest,accountId:'other'},
      {...latest,configuration:{...latest.configuration,instance_type:'other'}},
      {...latest,configuration:{image:'registry/branchline@sha256:'+'2'.repeat(64)}}])
    assert.equal(finishedRollout(target,other),false)
})

test('a native push can wake only Branchline main and never forwards commit metadata',()=>run(Effect.gen(function*(){
  const source={namespace:'default',repoName:'branchline'}
  const payload={ref:'refs/heads/main',after:sha}
  const event={type:'cf.artifacts.repo.pushed',source,payload}
  const decode=S.decodeUnknownEffect(mainPush)
  assert.deepEqual(yield* decode({...event,id:'delivery',payload:{...payload,commits:[{message:'private'}]}}),event)
  assert.ok(yield* Effect.isSuccess(decode({...event,source:{...source,type:'artifacts.repo'}})))
  for(const change of [{type:'cf.artifacts.repo.deleted'},{source:{...source,type:'other'}},{source:{...source,namespace:'other'}},
    {source:{...source,repoName:'other'}},{payload:{...payload,ref:'refs/heads/work'}},{payload:{...payload,after:'HEAD'}}]){
    assert.equal(yield* Effect.isSuccess(decode({...event,...change})),false)
  }
})))

test('a single run timeline aligns observed stages with build timings and queue waits',()=>{
  const [checkout,,policy]=queuedJobs()
  const start=trackStage(checkout,{...checkout,state:'running'},750)
  assert.equal(timeline([start]).measured,0)
  const finish=trackStage(start,{...start,state:'passed'},3450)
  assert.deepEqual(finish.timing,{startMs:750,elapsedMs:2700})
  assert.equal(finish.duration,3)
  const begin=trackStage(policy,{...policy,state:'running'},5000)
  const check=trackStage(begin,{...policy,state:'passed',duration:2,
    timing:{startMs:350,readyMs:250,elapsedMs:1570,needs:['Build dashboard']}},6700)
  assert.deepEqual(check.timing,{startMs:5000,readyMs:4900,elapsedMs:1570,needs:['Build dashboard']})
  assert.equal(timeline([finish,check]).span,6570)
})

test('production messages cannot supply a token, command or alternate branch',()=>run(Effect.gen(function*(){
  const decode=S.decodeUnknownEffect(pipelineMessage,strict)
  const command={kind:'claim',source:{id:'private-test',sha}}
  assert.deepEqual(yield* decode(command),command)
  for(const extra of [{token:'test'},{cmd:'other'},{branch:'dev'},{sha:'HEAD'}]){
    assert.equal(yield* Effect.isSuccess(decode({...command,source:{...command.source,...extra}})),false)
  }
  assert.equal(yield* Effect.isSuccess(decode({kind:'promote',id,source:command.source,artifact:'123'})),false)
})))

test('the release envelope rejects traversal, provider files, missing modules, duplicate paths and malformed bytes',()=>run(Effect.gen(function*(){
  const files=['.output/worker/engine.wasm','.output/worker/index.js','dist/index.html','dist/assets/page.js'].map(path=>({path,body:'YWJj'}))
  assert.deepEqual(yield* decodePayload({files,artifact}),{files,artifact})
  yield* rejects(decodePayload({artifact,files:files.slice(1)}),/unique/)
  yield* rejects(decodePayload({artifact,files:[...files,files[0]]}),/unique/)
  yield* rejects(decodePayload({artifact,files:[...files,{path:'dist/script.js',body:'Y'}]}),/Invalid/)
  for(const path of ['dist/../alchemy.run.ts','dist/.env','../dist/a.js','dist//a.js','/dist/a.js','.output/worker/package.json',
    'node_modules/a.js','.alchemy/state.json','dist\\..\\a.js','dist/a.js\0','dist/%2e%2e/a.js']){
    assert.equal(yield* Effect.isSuccess(decodePayload({artifact,files:[...files,{path,body:'YQ=='}]})),false,path)
  }
})))
