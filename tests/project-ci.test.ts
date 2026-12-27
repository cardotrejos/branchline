import {strict as assert} from 'node:assert'
import {randomUUID} from 'node:crypto'
import {mkdtemp,readFile,writeFile,symlink,rm,mkdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {collectOutput,prepareOutput,fileDigest,validateOutput} from '../scripts/runner/project-files.ts'
import {projectRequest,recipe,projectTarget,maxArtifactBytes,type Recipe,type ProjectTicket} from '../shared/project-ci.ts'
import {managedProject,soleVersion} from '../shared/project-target.ts'
import {strict} from '../shared/model.ts'
import {suggest} from '../shared/detect.ts'
import {rejects,run,step} from './runtime.ts'

const plan:Recipe={install:'npm ci',test:'npm test',build:'npm run build',onPush:true,
  directory:'apps/site',deploy:'static',output:'dist'}
const project:ProjectTicket={id:'cloud-'+randomUUID(),projectId:'gh-112',revision:randomUUID(),sha:'a'.repeat(40),
  owner:'sample',name:'app',branch:'main',recipe:plan,previous:null}
const body=Buffer.from('hello').toString('base64')
const file={path:'index.html',body}
const temp=Effect.acquireRelease(step(()=>mkdtemp(join(tmpdir(),'ci-output-'))),
  d=>step(()=>rm(d,{force:true,recursive:true})).pipe(Effect.orDie))

test('detection keeps script names, prefers CI scripts and honors package managers and locks',()=>{
  const scripts={'build:ci':'do not expose',build:'compile',test:'no test specified','test:ci':'test',
    'bad;command':'bad','-arg':'bad',check:null,lint:'check'}
  const files=['package.json','pnpm-lock.yaml']
  const selected=suggest('packages/site',files,{scripts})
  assert.deepEqual(selected,{directory:'packages/site',manager:'pnpm',scripts:['build:ci','build','test:ci','lint'],
    install:'corepack pnpm install --frozen-lockfile',build:'corepack pnpm run build:ci',test:'corepack pnpm run test:ci'})
  assert.equal(suggest('',files,{packageManager:'npm@10',scripts}).install,'npm install')
  assert.equal(suggest('',['package.json','npm-shrinkwrap.json']).install,'npm ci')
  assert.equal(suggest('',['package.json','yarn.lock'],{packageManager:'yarn@4.0.0'}).install,'corepack yarn install --immutable')
  assert.equal(suggest('',['package.json','yarn.lock'],{packageManager:'yarn@1.22.0'}).install,'corepack yarn install --frozen-lockfile')
  assert.match(suggest('',['package.json','bun.lockb']).install,/bun@.* install --frozen-lockfile$/)
  assert.equal(suggest('',['package.json'],{scripts:{test:'echo no test specified'}}).test,'')
  assert.equal(suggest('',['unknown']).manager,'custom')
  for(const [file,tool] of Object.entries({'package.blood':'Blood','go.mod':'Go','mix.exs':'Elixir',
    'requirements.txt':'Python','pyproject.toml':'Python',Makefile:'Make','index.html':'html'})){
    const auto=suggest('src',[file])
    assert.equal(auto.manager,tool)
    assert.ok(auto.test.trim()&&auto.build.trim())
  }
})

test('reviewed settings have strict project, credential, output and command boundaries',()=>{
  const valid={kind:'enable',projectId:project.projectId,revision:null,recipe:plan,
    branch:project.branch,sha:project.sha,installation:987,publish:projectTarget(project.projectId)}
  const decode=S.decodeUnknownSync(projectRequest,strict)
  assert.deepEqual(decode(valid),valid)
  for(const mutation of [{projectId:'gh-0'},{projectId:'gh-01'},{projectId:'cf-112'},{projectId:'gh-9007199254740992'},
    {token:'inline'},{url:'https://example.com'},{target:'branchline-studio'},{deployCommand:'npm deploy'},{sha:'main'}])
    assert.throws(()=>decode({...valid,...mutation}))
  for(const mutation of [{test:''},{build:' '},{test:'npm test\nmake'},{install:'a'.repeat(401)},
    {output:''},{output:'app/../private'},{output:'/dist'},{output:'.env'},{output:'dist//file'},
    {output:'dir\\name'},{deploy:'off'},{deploy:'worker',output:'index.ts'},{directory:'../outside'}])
    assert.equal(S.is(recipe)({...plan,...mutation}),false)
  assert.ok(S.is(recipe)({...plan,deploy:'worker',output:'dist/main.mjs'}))
  assert.ok(S.is(recipe)({...plan,install:'',output:'',deploy:'off'}))
})

test('only a canonical bounded file tree can cross into the deployer',()=>run(Effect.gen(function*(){
  const accept=(files:{path:string;body:string}[])=>validateOutput('static',{files,artifact:fileDigest('static',files)})
  for(const path of ['../index.html','index.html/..','/tmp/out','C:\\out','node_modules/x.js','_worker.js','_redirects',
    'nested/.env','app/secrets.pem','app/key.key','wrangler.jsonc','cloudflare.config.ts','worker/cloudflare.config.ts','package-lock.json','x.map','app/hidden/.git/config'])
    assert.equal(yield* Effect.isSuccess(accept([file,{path,body}])),false,path)
  yield* rejects(accept([file,file]),/duplicate/)
  yield* rejects(accept([{path:'z.js',body},file]),/duplicate/)
  yield* rejects(accept([{...file,body:'Q=='}]),/Invalid/)
  yield* rejects(accept([{...file,body:''}]),/index.html/)
  yield* rejects(validateOutput('static',{files:[file],artifact:'0'.repeat(64)}),/changed/)
  yield* rejects(validateOutput('worker',{files:[file],artifact:fileDigest('worker',[file])}),/module/)
  const base=yield* accept([file])
  assert.equal(base.files[0].path,file.path)
})))

test('pack a real site, verify the gate and reconstruct only public files in a fresh directory',()=>run(Effect.scoped(Effect.gen(function*(){
  const root=yield* temp
  const source=join(root,'apps/site/dist')
  yield* step(()=>mkdir(source+'/assets',{recursive:true}))
  yield* step(()=>writeFile(root+'/.env','private'))
  yield* step(()=>writeFile(source+'/index.html','<b>Hello</b>'))
  yield* step(()=>writeFile(source+'/assets/logo.svg','<svg/>'))
  const initial=yield* collectOutput(root,plan)
  const dir=join(root,'release')
  yield* prepareOutput(plan,initial,dir)
  assert.deepEqual(initial.files.map(f=>f.path),['assets/logo.svg','index.html'])
  assert.equal(yield* step(()=>readFile(dir+'/index.html','utf8')),'<b>Hello</b>')
  assert.equal(yield* Effect.isSuccess(step(()=>readFile(dir+'/.env'))),false)
  yield* rejects(prepareOutput(plan,initial,dir),/EEXIST/)
  yield* step(()=>writeFile(source+'/index.html','Changed'))
  assert.notEqual((yield* collectOutput(root,plan)).artifact,initial.artifact)
  yield* step(()=>symlink(root+'/.env',source+'/app.js'))
  yield* rejects(collectOutput(root,plan),/regular/)
  yield* step(()=>symlink(source,root+'/link'))
  yield* rejects(collectOutput(root,{...plan,directory:'',output:'link'}),/links/)
  yield* step(()=>writeFile(source+'/entry.js','export default { fetch(){return new Response("fixture")} }'))
  const worker={...plan,deploy:'worker' as const,output:'dist/entry.js'}
  const bundle=yield* collectOutput(root,worker)
  assert.equal(bundle.files.length,1)
  assert.equal(yield* prepareOutput(worker,bundle,dir),yield* step(()=>readFile(source+'/entry.js','utf8')))
  yield* step(()=>writeFile(source+'/entry.js',Buffer.alloc(maxArtifactBytes+1)))
  yield* rejects(collectOutput(root,worker),/regular/)
}))))

test('a project never adopts an unrelated Worker or records a partial rollout',()=>{
  const marker=project.id+':'+project.sha
  const artifact='7'.repeat(64)
  const metadata={ALCHEMY_CLOUDFLARE_ACCOUNT_ID:'account',ALCHEMY_PHASE:'runtime',ALCHEMY_STACK_NAME:'BranchlineProject',
    ALCHEMY_STAGE:project.projectId,ALCHEMY_WORKER_NAME:projectTarget(project.projectId),
    BRANCHLINE_PROJECT:project.projectId,BRANCHLINE_BUNDLE_SHA256:artifact,BRANCHLINE_RELEASE:marker}
  const vars=Object.entries(metadata).map(([name,text])=>({name,text,type:'plain_text'}))
  const settings=[...vars,{name:'ASSETS',type:'assets'}]
  assert.ok(managedProject(settings,'account',project,artifact))
  assert.ok(!managedProject(settings,'another',project))
  assert.ok(!managedProject(settings,'account',{...project,projectId:'gh-5'}))
  assert.ok(!managedProject(settings,'account',project,'d'.repeat(64)))
  assert.ok(!managedProject(settings,'account',{...project,sha:'d'.repeat(40)},artifact))
  assert.ok(!managedProject(vars,'account',project,artifact))
  assert.ok(!managedProject([...settings,{name:'USER_SECRET',type:'secret_text'}],'account',project))
  assert.ok(!managedProject([...settings,settings[0]],'account',project))
  const version=randomUUID()
  const traffic=(...shares:number[])=>soleVersion({success:true,result:{deployments:[{versions:shares.map(
    percentage=>({version_id:version,percentage}))}]}})
  assert.equal(traffic(100),version)
  assert.equal(traffic(99),null)
  assert.equal(traffic(100,0),null)
  assert.equal(traffic(),null)
})
