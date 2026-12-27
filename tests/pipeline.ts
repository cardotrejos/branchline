import {strict as assert} from 'node:assert'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {build} from 'esbuild'
import {Miniflare,Response as LocalResponse} from 'miniflare'
import * as Effect from 'effect/Effect'
import {releaseMarker,stages,type PipelineMessage,type ResponseForCI} from '../shared/pipeline.ts'
import {step,suite} from './runtime.ts'

// Exercise the controller's real fetch options in workerd. Node accepts
// redirect modes that the production compatibility date can reject.
const testProbes=Effect.gen(function*(){
  const bundle=yield* step(()=>build({entryPoints:['tests/probe-worker.ts'],write:false,
    bundle:true,platform:'browser',format:'esm',conditions:['workerd','worker'],target:'es2023'}))
  const seen:string[]=[]
  const live=randomUUID(),previous=randomUUID()
  let mode='current'
  const denial={error:'Sign in to open this workspace.'}
  const mf=yield* Effect.acquireRelease(Effect.sync(()=>new Miniflare({workers:[{
    config:{name:'probe',compatibilityDate:'2026-12-01',compatibilityFlags:['nodejs_compat','global_fetch_strictly_public'],
      manifest:{mainModule:'probe.js',modules:{'probe.js':{type:'esm',contents:bundle.outputFiles[0].text}}}},
    dev:{outboundService:{type:'fetcher',handler:request=>{
      const {pathname}=new URL(request.url)
      if(pathname.startsWith('/client/v4/accounts/account/workers/scripts/branchline-studio/')){
        assert.equal(request.headers.get('Authorization'),'Bearer fixture')
        if(mode==='outage')return new LocalResponse('',{status:503})
        const versions=mode==='split'?[{version_id:previous,percentage:1},{version_id:live,percentage:99}]:
          [{version_id:live,percentage:100}]
        const bindings=[
          {name:'BRANCHLINE_RELEASE',type:'plain_text',text:'cloud-11111111-1111-1111-1111-111111111111:'+(mode==='wrong'?'c':'b').repeat(40)},
          {name:'BRANCHLINE_BUNDLE_SHA256',type:'plain_text',text:(mode==='digest'?'e':'d').repeat(64)}
        ]
        if(mode==='repeat')bindings.push(bindings[0])
        return LocalResponse.json({success:true,result:pathname.endsWith('/settings')?{bindings}:
          {deployments:[{versions},{versions:[{version_id:previous,percentage:100}]}]}})
      }
      seen.push(pathname)
      if(pathname==='/api/moved')return LocalResponse.redirect('https://studio.test/api/private',302)
      if(pathname==='/api/public')return LocalResponse.json(denial)
      if(pathname==='/api/malformed')return new LocalResponse('bad',{status:401})
      const body=pathname==='/api/private'?denial:{...denial,unexpected:true}
      return LocalResponse.json(body,{status:401})
    }}}
  }]})),value=>step(()=>value.dispose()).pipe(Effect.orDie))
  const cases=['private','moved','public','malformed','extra']
  for(const name of cases){
    const response=yield* step(()=>mf.dispatchFetch('https://controller.test/'+name))
    assert.equal(response.status,name==='private'?200:400,yield* step(()=>response.text()))
  }
  assert.deepEqual(seen,cases.map(name=>'/api/'+name))
  for(mode of ['outage','split','wrong','digest','repeat','current']){
    const response=yield* step(()=>mf.dispatchFetch('https://controller.test/serving'))
    assert.equal(response.status,mode==='current'?200:409)
    if(response.ok)assert.equal(yield* step(()=>response.text()),live)
  }
}).pipe(Effect.scoped)

suite(Effect.scoped(Effect.gen(function*(){
  yield* testProbes
  const code=yield* step(()=>readFile('.output/worker/index.js','utf8'))
  const blood=yield* step(()=>readFile('.output/worker/engine.wasm'))
  const version=randomUUID(),artifact='d'.repeat(64)
  const options=(marker='',digest=artifact)=>({workers:[{config:{
    name:'preview',compatibilityDate:'2026-12-01',compatibilityFlags:['nodejs_compat'],
    manifest:{mainModule:'fixture.js',modules:{
      'fixture.js':{type:'esm' as const,contents:`import {Studio as Base} from './index.js'
        export {default} from './index.js'
        export class Studio extends Base {
          requestChecks(branch,sha,pair){ return this.ctx.storage.transactionSync(()=>this.enqueueChecks(branch,sha,undefined,pair)) }
        }`},
      'index.js':{type:'esm' as const,contents:code},
      'engine.wasm':{type:'wasm' as const,contents:new Uint8Array(blood)}}},
    exports:{Studio:{type:'durable-object' as const,storage:'sqlite' as const}},
    env:{
      STUDIO:{type:'durable-object' as const,worker:'preview',exportName:'Studio'},
      CF_VERSION_METADATA:{type:'json' as const,value:{id:version}},
      REPOS:{type:'json' as const,value:true},
      BRANCHLINE_RELEASE:{type:'json' as const,value:marker},
      BRANCHLINE_BUNDLE_SHA256:{type:'json' as const,value:digest}
    }
  }}]})
  const mf=yield* Effect.acquireRelease(Effect.sync(()=>new Miniflare(options())),
    value=>step(()=>value.dispose()).pipe(Effect.orDie))
  const send=Effect.fn('test.pipeline')(function*(message:PipelineMessage){
    const namespace=yield* step(()=>mf.getDurableObjectNamespace('STUDIO','preview'))
    const studio=namespace.get(namespace.idFromName('studio')) as unknown as {pipeline(input:PipelineMessage):Promise<ResponseForCI>}
    return yield* step(()=>studio.pipeline(message))
  })
  const source={id:'production-test',sha:'a'.repeat(40)}
  const fresh={...source,sha:'b'.repeat(40)}
  const claim={kind:'claim',source} as const
  const wakeups=yield* Effect.forEach(Array.from({length:5}),()=>send(claim),{concurrency:5})
  const [ticket,...other]=wakeups.flatMap(r=>r.ticket?[r.ticket]:[])
  assert.ok(ticket&&other.length===0)
  const complete=Effect.fn('test.gate')(function*(id:string){
    for(const name of stages.slice(0,8)){
      assert.equal((yield* send({kind:'step',id,job:{name,state:'passed',steps:[],duration:1}})).status,'ok')
    }
  })
  assert.equal((yield* send({kind:'promote',id:ticket.id,source,artifact})).status,'rejected')
  assert.equal((yield* send({kind:'claim',source:fresh})).status,'idle')
  yield* complete(ticket.id)
  assert.equal((yield* send({kind:'promote',id:ticket.id,source:fresh,artifact})).status,'superseded')
  assert.equal((yield* send({kind:'promote',id:ticket.id,source,artifact})).status,'rejected')
  const run=(yield* send({kind:'claim',source:fresh})).ticket!
  assert.equal(run.sha,fresh.sha)
  yield* complete(run.id)
  const promote={kind:'promote',id:run.id,source:fresh,artifact} as const
  assert.equal((yield* send({...promote,source:{...fresh,id:'replaced-repo'}})).status,'rejected')
  assert.equal((yield* send(promote)).status,'ok')
  assert.equal((yield* send(promote)).status,'rejected')
  const receipt={kind:'receipt',id:run.id,version} as const
  assert.equal((yield* send(receipt)).status,'waiting')
  // Replace the serving code and bindings without replacing the SQLite state.
  yield* step(()=>mf.setOptions(options(releaseMarker(run),'f'.repeat(64))))
  assert.equal((yield* send(receipt)).status,'waiting')
  yield* step(()=>mf.setOptions(options(releaseMarker(run))))
  assert.equal((yield* send({...receipt,version:randomUUID()})).status,'waiting')
  assert.equal((yield* send(receipt)).status,'recorded')
  assert.equal((yield* send(receipt)).status,'recorded')
  assert.equal((yield* send({kind:'claim',source:fresh})).status,'idle')
  const failed=(yield* send({kind:'claim',source})).ticket!
  assert.equal((yield* send({kind:'stop',id:failed.id,reason:'Failed checkout'})).status,'ok')
  assert.equal((yield* send(claim)).status,'idle')
  assert.equal((yield* send({...promote,id:failed.id,source})).status,'rejected')
  const namespace=yield* step(()=>mf.getDurableObjectNamespace('STUDIO','preview'))
  const stub=namespace.get(namespace.idFromName('studio')) as unknown as {requestChecks(branch:string,sha:string,pair?:boolean):Promise<{id:string}>}
  const queue=(sha:string)=>step(()=>stub.requestChecks('feature/example',sha))
  const requests=yield* Effect.forEach([1,2,3],()=>queue(fresh.sha),{concurrency:3})
  assert.equal(new Set(requests.map(r=>r.id)).size,1)
  const first=(yield* send({kind:'claimChecks'})).ticket!
  assert.equal(first.id,requests[0].id)
  assert.equal(first.branch,'feature/example')
  assert.equal((yield* send({kind:'claimChecks'})).status,'idle')
  assert.equal((yield* send({kind:'finishChecks',id:first.id,sha:first.sha})).status,'rejected')
  yield* complete(first.id)
  assert.equal((yield* send({...promote,id:first.id})).status,'rejected')
  assert.equal((yield* send({...receipt,id:first.id})).status,'rejected')
  assert.equal((yield* send({kind:'finishChecks',id:first.id,sha:source.sha})).status,'superseded')
  assert.equal((yield* send({kind:'finishChecks',id:first.id,sha:first.sha})).status,'rejected')
  const second=yield* queue(source.sha)
  assert.equal((yield* send(claim)).status,'idle')
  assert.equal((yield* send({kind:'claimChecks'})).ticket?.id,second.id)
  yield* complete(second.id)
  const finish={kind:'finishChecks',id:second.id,sha:source.sha} as const
  assert.equal((yield* send(finish)).status,'ok')
  assert.equal((yield* send(finish)).status,'ok')
  assert.equal((yield* send({...promote,id:second.id,source})).status,'rejected')
  assert.equal((yield* send({kind:'claimChecks'})).status,'idle')
  const trial=yield* step(()=>stub.requestChecks('feature/compare',source.sha,true))
  assert.equal((yield* send({kind:'claimChecks'})).status,'idle')
  const request=yield* send({kind:'claimChecks',policy:'d'.repeat(64)})
  assert.ok(request.ticket?.comparePreview)
  assert.equal(request.ticket?.id,trial.id)
  yield* complete(trial.id)
  assert.equal((yield* send({...finish,id:trial.id})).status,'rejected','a pair requires two measured legs')
  assert.equal((yield* send({...promote,id:trial.id})).status,'rejected')
  assert.equal((yield* send({kind:'stop',id:trial.id,reason:'Missing experiment.'})).status,'ok')
  console.log('Production lease, stale and failed builds, worker replacement and exact release receipts passed.')
})))
