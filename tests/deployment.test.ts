import * as Effect from 'effect/Effect'
import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {workerName,validatePlan,validateBindings,type Binding} from '../infra/target.ts'
import {inspectSource} from '../scripts/effect-policy.ts'
import {run,rejects} from './runtime.ts'

const zero={adopted:0,create:0,update:0,noop:0,replace:0,delete:0,orphaned:0,run:0}
test('the production plan updates or adopts only the original Worker',()=>run(Effect.gen(function*(){
  assert.equal(yield* workerName('production'),'branchline-oss')
  assert.equal(yield* workerName('recovery-abcd1234'),'branchline-oss-recovery-abcd1234')
  yield* rejects(workerName('live_personal'),/stage/)
  for(const change of ['adopted','update','noop'])yield* validatePlan({...zero,[change]:1},true)
  yield* validatePlan({...zero,create:1},false)
  yield* rejects(validatePlan({...zero,create:1},true),/disagree/)
  yield* rejects(validatePlan({...zero,update:1},false),/disagree/)
  for(const change of ['replace','delete','run','orphaned','create']){
    yield* rejects(validatePlan({...zero,update:1,[change]:1},true),/destructive/)
  }
})))

test('owner, storage and repository identities are checked before adoption',()=>run(Effect.gen(function*(){
  const target={account:'test',name:'branchline-studio',stage:'production'}
  const bindings:Binding[]=[
    {name:'OWNER_KEY',type:'plain_text',text:'public'},
    {name:'STUDIO',type:'durable_object_namespace',class_name:'Studio',namespace_id:'original'},
    {name:'REPOS',type:'artifacts',namespace:'default'},
    {name:'ASSETS',type:'assets'},
    {name:'CF_VERSION_METADATA',type:'version_metadata'}
  ]
  assert.equal(yield* validateBindings(bindings,'public',true,target),'original')
  const managed=[...bindings,...Object.entries({
    ALCHEMY_STAGE:target.stage,ALCHEMY_PHASE:'runtime',ALCHEMY_STACK_NAME:'Branchline',
    ALCHEMY_WORKER_NAME:target.name,ALCHEMY_CLOUDFLARE_ACCOUNT_ID:target.account,
    BRANCHLINE_BUNDLE_SHA256:'a'.repeat(64)
  }).map(([name,text])=>({name,type:'plain_text',text}))]
  assert.equal(yield* validateBindings(managed,'public',true,{...target,artifact:'a'.repeat(64)}),'original')
  const vault=[...managed,{name:'GITHUB_VAULT_KEY',type:'secret_text'},{name:'GITHUB_VAULT_ID',type:'plain_text',text:'pin'}]
  assert.equal(yield* validateBindings(vault,'public',true,{...target,vaultId:'pin'}),'original')
  yield* rejects(validateBindings(vault,'public',true,{...target,vaultId:'other'}),/vault/)
  yield* rejects(validateBindings(managed,'public',true,{...target,vaultId:'pin'}),/vault/)
  yield* rejects(validateBindings([...vault,{name:'GITHUB_TEST_ORIGIN',type:'plain_text'}],'public',true,{...target,vaultId:'pin'}),/Unmanaged/)
  yield* rejects(validateBindings(vault.map(b=>b.name==='GITHUB_VAULT_KEY'?{...b,type:'plain_text'}:b),'public',true,{...target,vaultId:'pin'}),/vault/)
  yield* rejects(validateBindings(managed,'public',true,{...target,stage:'other'}),/identity/)
  yield* rejects(validateBindings(managed,'public',true,{...target,artifact:'b'.repeat(64)}),/bundle/)
  yield* rejects(validateBindings(bindings,'different',true,target),/profile/)
  yield* rejects(validateBindings(bindings.filter(b=>b.name!=='STUDIO'),'public',true,target),/namespace/)
  yield* rejects(validateBindings(bindings,'public',false,target),/Git binding/)
  yield* rejects(validateBindings([...bindings,{name:'EXTRA',type:'plain_text'}],'public',true,target),/Unmanaged/)
})))

test('Effect is enforced even when a module already imports it',()=>{
  const prefix="import * as Effect from 'effect/Effect'\n"
  const check=(code:string)=>inspectSource('src/new.ts',prefix+code)
  assert.ok(inspectSource('src/new.ts','export const run=()=>1').length)
  assert.deepEqual(check('const read=Effect.tryPromise(signal=>fetch(url,{signal}))'),[])
  assert.deepEqual(check('const recover=Effect.catch(handle)'),[])
  for(const snippet of [
    'async function task(){}','const job=await service()','new Promise(done=>done(1))',
    'Promise.all(tasks)','service().then(f)','fetch(url)','window.setTimeout(work,1)',
    'Effect.runPromise(job)','Effect.runFork(job)',"import {runSync as run} from 'effect/Effect'"
  ])assert.ok(check(snippet).length,snippet)
})
