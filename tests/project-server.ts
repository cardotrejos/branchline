import {strict as assert} from 'node:assert'
import {randomUUID} from 'node:crypto'
import {readFile,mkdtemp,rm} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {build} from 'esbuild'
import {Miniflare,Response as LocalResponse,type Request as LocalRequest} from 'miniflare'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {appRegistration} from '../shared/connection.ts'
import {catalogSchema} from '../shared/catalog.ts'
import {strict} from '../shared/model.ts'
import type {ProjectMessage,ProjectReply} from '../shared/project-ci.ts'
import type {PipelineMessage,ResponseForCI} from '../shared/pipeline.ts'
import {githubProvider,installation} from './github-provider.ts'
import {step} from './runtime.ts'

// Boot the deployed Studio module with disposable storage and a loopback GitHub
// provider. Exercise runner RPC via a real service binding, never a test route.
export const projectServer=Effect.fn('test.projectServer')(function*(withRunner=false,repositoryCount=2){
  const directory=yield* Effect.acquireRelease(step(()=>mkdtemp(join(tmpdir(),'branchline-project-'))),
    dir=>step(()=>rm(dir,{recursive:true,force:true,maxRetries:3})).pipe(Effect.orDie))
  process.env.BRANCHLINE_HOME=join(directory,'profile')
  const {ownerAt}=yield* step(()=>import('../scripts/owner.ts'))
  const {admin,publicValue,privatePath}=ownerAt(join(directory,'profile'))
  assert.ok(privatePath.startsWith(directory+'/'))
  const key=yield* publicValue()
  const provider=yield* githubProvider()
  const {settings,deliver}=provider
  provider.state.ids=Array.from({length:repositoryCount},(_,i)=>i+1)
  const code=yield* step(()=>readFile('.output/worker/index.js','utf8'))
  const blood=yield* step(()=>readFile('.output/worker/engine.wasm'))
  const json=(value:string)=>({type:'json' as const,value})
  const expected={id:'',scenario:'',calls:[] as string[]}
  const fixture=withRunner?yield* step(()=>build({entryPoints:['tests/runner/project.ts'],write:false,
    bundle:true,platform:'browser',format:'esm',conditions:['workerd','worker'],target:'es2023',
    external:['cloudflare:*','node:*'],plugins:[{name:'blood',setup(builder){
      builder.onResolve({filter:/\/engine\.wasm$/},()=>({path:'./engine.wasm',external:true}))
    }}]})):null
  const runner=fixture?[{
    config:{name:'sim-runner',compatibilityDate:'2026-12-01',compatibilityFlags:['nodejs_compat','global_fetch_strictly_public'],
      manifest:{mainModule:'runner.js',modules:{
        'runner.js':{type:'esm' as const,contents:fixture.outputFiles[0].text},
        'engine.wasm':{type:'wasm' as const,contents:new Uint8Array(blood)}}},
      env:{STUDIO:{type:'durable-object' as const,worker:'preview',exportName:'Studio'},
        RELEASE_POLICY:json('1'.repeat(64)),STUDIO_ORIGIN:json('https://branchline-studio.sample.workers.dev'),
        ACCOUNT_ID:json('sample-account'),DEPLOY_TOKEN:json('self-placeholder'),PROJECT_DEPLOY_TOKEN:json('project-placeholder')}},
    dev:{outboundService:{type:'fetcher' as const,handler:(request:LocalRequest)=>{
      const authorization=request.headers.get('authorization')
      const {ci}=provider
      if(request.url==='https://api.github.com/installation/token'&&request.method==='DELETE'){
        const grant=authorization?.slice('Bearer '.length)??''
        assert.ok([1,2].includes(ci.grants.get(grant)??0))
        ci.grants.delete(grant)
        ci.revoked++
        expected.calls.push('revoke')
        return new LocalResponse(null,{status:204})
      }
      const base='https://api.cloudflare.com/client/v4/accounts/sample-account/workers/scripts/bl-gh-2/'
      assert.ok(request.url.startsWith(base)&&request.method==='GET'&&authorization==='Bearer project-placeholder')
      const name=request.url.slice(base.length)
      expected.calls.push(name)
      const flags={ALCHEMY_CLOUDFLARE_ACCOUNT_ID:'sample-account',ALCHEMY_PHASE:'runtime',
        ALCHEMY_STACK_NAME:'BranchlineProject',ALCHEMY_STAGE:'gh-2',ALCHEMY_WORKER_NAME:'bl-gh-2',BRANCHLINE_PROJECT:'gh-2',
        BRANCHLINE_BUNDLE_SHA256:'b2e20dd6c1881abe5022b3ada070a8aad4058f397849f677f22e3f54f5a90f5d',BRANCHLINE_RELEASE:(expected.scenario==='wrong'?'wrong':expected.id)+':'+ci.head}
      const records:Record<string,unknown>={
        settings:{bindings:[...Object.entries(flags).map(([name,text])=>({name,text,type:'plain_text'})),{name:'ASSETS',type:'assets'}]},
        deployments:{deployments:[{versions:[{version_id:(expected.scenario==='deploy'?'77777777':expected.scenario==='approved'?'88888888':'99999999')+'-0000-4777-8000-111111111111',percentage:100}]}]},
        subdomain:{enabled:true,previews_enabled:false}
      }
      assert.ok(Object.hasOwn(records,name))
      return LocalResponse.json({success:true,result:records[name]})
    }}}
  }]:[]
  const options:ConstructorParameters<typeof Miniflare>[0]={workers:[{config:{
    name:'preview',compatibilityDate:'2026-12-01',compatibilityFlags:['nodejs_compat'],
    manifest:{mainModule:'fixture.js',modules:{
      'fixture.js':{type:'esm',contents:`import {Studio as Base} from './index.js'
        export {default} from './index.js'
        export class Studio extends Base {
          fixture(id,op){
            const run=this.nativeRuns().find(r=>r.id===id)
            if(op==='roll-day')this.ctx.storage.sql.exec('UPDATE ci_days SET day=day-1 WHERE project=?',run.projectId)
            if(op==='expire')this.saveNativeRun({...run,review:{...run.review,expiresAt:'2020-01-01T00:00:00Z'}})
            if(op==='corrupt')this.ctx.storage.sql.exec("UPDATE ci_chunk SET body=replace(body,'YQ==','Yg==') WHERE id=?",id)
            if(op==='remove')this.ctx.storage.sql.exec('DELETE FROM ci_chunk WHERE id=?',id)
            if(op==='retarget'){const c=this.config(run.projectId);this.storeConfig({...c,version:crypto.randomUUID()})}
          }
        }`},
      'index.js':{type:'esm',contents:code},'engine.wasm':{type:'wasm',contents:new Uint8Array(blood)}}},
    exports:{Studio:{type:'durable-object',storage:'sqlite'}},
    assets:{directory:resolve('dist'),notFoundHandling:'single-page-application',hasUserWorker:true,runWorkerFirst:true},
    env:{
      ASSETS:{type:'assets'},STUDIO:{type:'durable-object',worker:'preview',exportName:'Studio'},
      CF_VERSION_METADATA:{type:'json',value:{id:randomUUID()}},OWNER_KEY:json(key),
      GITHUB_TEST_ORIGIN:json(settings.origin),GITHUB_VAULT_KEY:json(settings.vault)
    }
  }},...runner]}
  const mf=yield* Effect.acquireRelease(Effect.sync(()=>new Miniflare(options)),m=>step(()=>m.dispose()).pipe(Effect.orDie))
  const {origin}=yield* step(()=>mf.ready)
  const namespace=yield* step(()=>mf.getDurableObjectNamespace('STUDIO','preview'))
  let stub=namespace.get(namespace.idFromName('studio')) as unknown as {
    fixture(id:string,op:string):Promise<void>
    projectPipeline(input:ProjectMessage):Promise<ProjectReply>;pipeline(input:PipelineMessage):Promise<ResponseForCI>}
  const alter=(id:string,op:string)=>step(()=>stub.fixture(id,op))
  const reboot=Effect.fn('test.restartStudio')(function*(){
    yield* step(()=>mf.setOptions({...options,port:Number(new URL(origin).port)}))
    const ns=yield* step(()=>mf.getDurableObjectNamespace('STUDIO','preview'))
    stub=ns.get(ns.idFromName('studio')) as unknown as typeof stub
    if(withRunner)controller=yield* step(()=>mf.getWorker('sim-runner'))
  })
  const send=(message:ProjectMessage)=>step(()=>stub.projectPipeline(message))
  const production=(message:PipelineMessage)=>step(()=>stub.pipeline(message))
  let cookie=''
  const request=(path:string,body?:unknown,login=true)=>step(signal=>fetch(origin+'/api/'+path,{method:body?'POST':'GET',signal,
    body:body?JSON.stringify(body):undefined,redirect:'manual',headers:{'Content-Type':'application/json',
      'X-Branchline':'1',Origin:origin,...(login?{Cookie:cookie}:{})}}))
  const post=Effect.fn('test.api')(function*(body:unknown,expect=200){
    const response=yield* request('ci',body)
    const raw=yield* step(()=>response.json())
    provider.privateFields(raw)
    assert.equal(response.status,expect,(raw as {error?:string}).error)
    return raw
  })
  const catalog=(id='gh-1')=>request('catalog?page=project&ci=1&tab=runs&project='+id).pipe(
    Effect.flatMap(r=>step(()=>r.json())),Effect.flatMap(S.decodeUnknownEffect(catalogSchema,strict)))
  const signIn=Effect.fn('test.session')(function*(){
    const ticket=yield* admin<{code:string}>(origin,'/admin/ticket')
    const response=yield* request('auth/login',ticket,false)
    assert.equal(response.status,200)
    cookie=response.headers.get('set-cookie')!.split(';')[0]
    return cookie
  })
  const register=Effect.fn('test.register')(function*(ci=false,projectId='gh-1'){
    const setup=yield* (ci?request('ci',{kind:'register',projectId}):request('github/register',{owner:'sample'}))
    assert.equal(setup.status,200)
    const nonce=setup.headers.get('set-cookie')!.split(';')[0]
    const body=yield* S.decodeUnknownEffect(appRegistration,strict)(yield* step(()=>setup.json()))
    const target=JSON.parse(body.manifest)
    const callback=(value=nonce)=>step(signal=>fetch(target.redirect_url+'?code='+(ci?'ci-setup-code':'temporary-code')+
      '&state='+body.state,{signal,headers:{Cookie:value},redirect:'manual'}))
    return {target,callback}
  })
  const session=yield* signIn()
  const sync=yield* register()
  assert.equal((yield* sync.callback()).status,303)
  assert.equal((yield* deliver(origin,'installation',{installation,action:'created'})).status,202)
  for(let n=0;;n++){
    if((yield* catalog()).project?.id==='gh-1')break
    if(n===100)return yield* Effect.fail(Error('GitHub fixture did not sync.'))
    yield* Effect.sleep(80)
  }
  let controller=withRunner?yield* step(()=>mf.getWorker('sim-runner')):null
  const tick=Effect.fn('test.tick')(function*(id:string,scenario:'pass'|'fail'|'mismatch'|'deploy'|'hold'|'lost'|'readback'|'approved'|'wrong'){
    expected.scenario=scenario
    expected.id=id
    expected.calls=[]
    const ctrl=controller
    assert.ok(ctrl)
    const response=yield* step(()=>ctrl.fetch('https://fixture.test/'+scenario))
    assert.equal(response.status,200)
    const value=yield* S.decodeUnknownEffect(S.Struct({calls:S.Array(S.String),faults:S.Array(S.String)}),strict)(
      yield* step(()=>response.json()))
    assert.deepEqual(value.faults,[])
    const verify=['deployments','settings','subdomain']
    const calls=scenario==='deploy'?['revoke',...verify]:scenario==='approved'||scenario==='wrong'?verify:
      scenario==='readback'?[...verify,...verify]:scenario==='lost'?[]:['revoke']
    assert.deepEqual(expected.calls.sort(),calls.sort())
    return value.calls
  })
  return {...provider,alter,reboot,admin,tick,origin,session,send,production,request,post,catalog,register}
})
