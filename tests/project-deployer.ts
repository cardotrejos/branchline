import {strict as assert} from 'node:assert'
import {randomUUID} from 'node:crypto'
import {networkInterfaces} from 'node:os'
import {resolve} from 'node:path'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {childExit,io,required} from '../scripts/runtime.ts'
import {fileDigest,siteModule} from '../scripts/runner/project-files.ts'
import {managedProject,projectSettings} from '../shared/project-target.ts'
import {projectTarget,type ProjectTicket} from '../shared/project-ci.ts'
import {run,suite} from './runtime.ts'

// Exercise the installed Alchemy provider in the actual Linux release image.
// Mount only these two test adapters. The Docker daemon never receives an
// operator profile, working tree, account, Cloudflare token or real project.
const examples=S.Literals(['create','update','occupied','drift'])
const mode=S.Literals(['worker','static'])
const host=Effect.gen(function*(){
  const image=process.argv[2]??'branchline-runner:verify'
  yield* required(/^[a-z0-9][a-z0-9_.:/-]*$/.test(image),'Pass a local runner image.')
  for(const kind of mode.literals)for(const scenario of examples.literals){
    if(kind==='static'&&(scenario==='occupied'||scenario==='drift'))continue
    const files=['project-deployer.ts','runtime.ts'].flatMap(file=>['--mount',
      'type=bind,src='+resolve('tests',file)+',dst=/opt/release/tests/'+file+',readonly'])
    const {code}=yield* childExit('docker',['run','--rm','--pull=never','--platform','linux/amd64',
      '--network','none',...files,image,'node','--import','tsx','tests/project-deployer.ts','--offline',kind,scenario],{timeout:120_000})
    yield* required(code===0,'Check the offline '+kind+' '+scenario+' test.')
  }
})
const metadata=S.Struct({main_module:S.String,bindings:projectSettings.fields.result.fields.bindings,tags:S.optional(S.Array(S.String)),
  assets:S.optional(S.Struct({jwt:S.String}))})

const offline=Effect.gen(function*(){
  assert.equal(process.cwd(),'/opt/release')
  assert.ok(Object.values(networkInterfaces()).flat().every(n=>n?.internal))
  assert.ok(!process.env.CLOUDFLARE_API_TOKEN&&!process.env.CLOUDFLARE_ACCOUNT_ID)
  const deploy=yield* S.decodeUnknownEffect(mode)(process.argv[3])
  const scenario=yield* S.decodeUnknownEffect(examples)(process.argv[4])
  const account='a'.repeat(32),projectId='gh-78',name=projectTarget(projectId),site=deploy==='static'
  const token='offline-fixture'
  const version=randomUUID(),prior=randomUUID()
  const exists=scenario!=='create',update=scenario==='update'||scenario==='drift'
  const ticket:ProjectTicket={id:'cloud-'+randomUUID(),owner:'sample',name:'hello',projectId,
    sha:'a'.repeat(40),branch:'main',previous:update?prior:null,revision:randomUUID(),
    recipe:{directory:'',install:'',test:'npm test',build:'npm run build',onPush:false,deploy,output:site?'dist':'dist/worker.mjs'}}
  const script='throw Error("Do not evaluate project code in the deployer"); export default {}'
  const files=[{path:site?'index.html':'main.js',body:Buffer.from(site?'<html>Test</html>':script).toString('base64')}]
  const artifact=fileDigest(deploy,files)
  const previous={ALCHEMY_CLOUDFLARE_ACCOUNT_ID:account,ALCHEMY_PHASE:'runtime',ALCHEMY_STACK_NAME:'BranchlineProject',
    ALCHEMY_STAGE:projectId,ALCHEMY_WORKER_NAME:name,BRANCHLINE_PROJECT:projectId,
    BRANCHLINE_RELEASE:'cloud-'+randomUUID()+':'+'b'.repeat(40),BRANCHLINE_BUNDLE_SHA256:'7'.repeat(64)}
  let bindings:typeof metadata.Type.bindings=Object.entries(previous).map(([name,text])=>({name,text,type:'plain_text'}))
  if(site)bindings=[...bindings,{name:'ASSETS',type:'assets'}]
  let tags:readonly string[]=[],published=false,enabled=exists,assetHash='',bytesSent=false,reads=0,requests=0
  const ok=(result:unknown)=>Response.json({success:true,errors:[],messages:[],result})
  const fixture:typeof fetch=(input,init)=>run(Effect.gen(function*(){
    const req=new Request(input,init),url=new URL(req.url),verb=req.method
    const root='/client/v4/accounts/'+account+'/workers'
    assert.ok(++requests<45&&url.origin==='https://api.cloudflare.com'&&url.pathname.startsWith(root))
    const path=url.pathname.slice(root.length)
    if(verb==='POST'&&path==='/assets/upload'){
      assert.ok(site&&scenario==='create'&&assetHash&&!bytesSent)
      assert.equal(req.headers.get('Authorization'),'Bearer upload-fixture')
      assert.equal(url.searchParams.get('base64'),'true')
      const form=yield* io(()=>req.formData())
      const part=form.get(assetHash)
      assert.ok(part&&typeof part!=='string')
      assert.equal(yield* io(()=>part.text()),files[0].body)
      bytesSent=true
      return ok({jwt:'complete-fixture'})
    }
    assert.equal(req.headers.get('Authorization'),'Bearer '+token)
    if(verb==='GET'){
      if(path==='/subdomain')return ok({subdomain:'pilot'})
      if(path==='/scripts')return ok([{id:name,tag:'1'.repeat(32),etag:'fixture'}])
    }
    const target='/scripts/'+name
    assert.ok(path===target||path.startsWith(target+'/'))
    const suffix=path.slice(target.length)
    if(verb==='GET'&&!exists&&!published)return Response.json({success:false,errors:[
      {code:10007,message:'Worker not found.'}],messages:[],result:null},{status:404})
    if(verb==='GET'&&suffix==='/settings')return ok({bindings,tags,compatibility_date:'2026-12-01',observability:{enabled:false}})
    if(verb==='GET'&&suffix==='/deployments'){
      const id=published?version:scenario==='drift'&&++reads>1?randomUUID():prior
      return ok({deployments:[{id:randomUUID(),strategy:'percentage',versions:[{version_id:id,percentage:100}]}]})
    }
    if(suffix==='/subdomain'&&['GET','POST'].includes(verb)){
      if(verb==='POST'){
        assert.ok(published)
        assert.deepEqual(yield* io(()=>req.json()),{enabled:true,previews_enabled:false})
        enabled=true
      }
      return ok({enabled,previews_enabled:false})
    }
    if(verb==='POST'&&site&&suffix==='/assets-upload-session'){
      const body=yield* S.decodeUnknownEffect(S.Struct({manifest:S.Record(S.String,S.Struct({hash:S.NonEmptyString,size:S.Number}))}))(yield* io(()=>req.json()))
      assert.deepEqual(Object.keys(body.manifest),['/index.html'])
      const info=body.manifest['/index.html']
      assert.equal(info.size,Buffer.from(files[0].body,'base64').length)
      assetHash=info.hash
      return ok(exists?{jwt:'complete-fixture',buckets:[]}:{jwt:'upload-fixture',buckets:[[assetHash]]})
    }
    assert.ok(suffix===''&&verb==='PUT'&&!published)
    const parts=yield* io(()=>req.formData())
    const read=(key:string)=>Effect.gen(function*(){
      const part=parts.get(key)
      assert.ok(part)
      return typeof part==='string'?part:yield* io(()=>part.text())
    })
    const sent=yield* S.decodeUnknownEffect(S.fromJsonString(metadata))(yield* read('metadata'))
    assert.equal(yield* read(sent.main_module),site?siteModule:script)
    assert.equal(sent.assets?.jwt,site?'complete-fixture':undefined)
    bindings=sent.bindings
    tags=sent.tags??[]
    assert.ok(managedProject(bindings,account,ticket,artifact))
    published=true
    return ok({id:name,tag:'1'.repeat(32),deployment_id:version,logpush:false})
  }))
  Object.assign(process.env,{CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token,
    ALCHEMY_TELEMETRY_DISABLED:'1',CI:'true'})
  globalThis.fetch=fixture
  const {publishProject}=yield* io(()=>import('../infra/project.ts'))
  const apply=publishProject(ticket,{files,artifact},true)
  if(scenario==='occupied'||scenario==='drift'){
    const error=yield* Effect.flip(apply)
    assert.match(String(error),scenario==='occupied'?/Refusing to replace/:/active version changed/)
    assert.ok(!published)
  }else{
    const result=yield* apply
    assert.deepEqual(result,{version,url:'https://'+name+'.pilot.workers.dev',artifact})
    assert.ok(published&&enabled&&site===!!assetHash)
    assert.equal(bytesSent,site&&!exists)
  }
  console.log('Offline Alchemy release verified',deploy,scenario)
})
suite(process.argv[2]==='--offline'?offline:host)
