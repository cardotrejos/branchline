import * as Effect from 'effect/Effect'
import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {readFile} from 'node:fs/promises'
import {options,validateOrigin} from '../scripts/installer-options.ts'
import {workerName,validateBindings} from '../infra/target.ts'
import {run,rejects,step} from './runtime.ts'

test('the CLI cannot select an existing private namespace, runner or remote URL',()=>run(Effect.gen(function*(){
  assert.equal((yield* options(['--plan'])).plan,true)
  for(const args of [['--account','../../'],['--runner'],['--name','branchline-studio'],['--open','--plan'],['--code','--no-open']])
    yield* rejects(options(args),/account|option|Choose/i)
  yield* validateOrigin('https://branchline-oss.sample.workers.dev')
  for(const origin of ['https://branchline-studio.sample.workers.dev','https://branchline-oss.sample.workers.dev.fake','http://branchline-oss.example.workers.dev'])
    yield* rejects(validateOrigin(origin),/origin|URL/)
  const name=yield* workerName('production')
  const bindings=[{name:'OWNER_KEY',type:'plain_text',text:'fixture'},{name:'STUDIO',type:'durable_object_namespace',class_name:'Studio',namespace_id:'namespace'}]
  yield* rejects(validateBindings(bindings,'fixture',false,{name,account:'sample',stage:'production'}),/personal/)
})))
test('the isolated button template has SQLite, two empty secret prompts and no repository binding',()=>run(Effect.gen(function*(){
  const config=JSON.parse(yield* step(()=>readFile('deploy/wrangler.jsonc','utf8')))
  assert.equal(config.name,'branchline-personal')
  assert.equal(config.preview_urls,false)
  assert.equal(config.assets.run_worker_first,true)
  assert.equal(config.vars.BRANCHLINE_INSTALL,'button-v1')
  assert.equal(config.artifacts,undefined)
  assert.deepEqual(config.migrations,[{tag:'v1',new_sqlite_classes:['Studio']}])
  assert.equal(yield* step(()=>readFile('deploy/.dev.vars.example','utf8')),'BRANCHLINE_OWNER_CODE=\nBRANCHLINE_VAULT_SECRET=\n')
})))
