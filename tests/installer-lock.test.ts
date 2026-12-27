import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {readFile} from 'node:fs/promises'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {lockfile,lockInstaller,runtimePackages,stagingLock} from '../scripts/installer-lock.ts'
import {run,rejects,step} from './runtime.ts'

const lock=(packages:Record<string,object>)=>S.decodeUnknownEffect(lockfile)({lockfileVersion:3,packages})

test('every range below the installer resolves to an exact version',()=>run(Effect.gen(function*(){
  const locked=yield* lockInstaller(yield* lock({
    '':{},
    'node_modules/app':{version:'1.0.0',dependencies:{ranged:'^2.0.0',exact:'3.0.0'},optionalDependencies:{native:'^4.0.0',absent:'^1.0.0'}},
    'node_modules/ranged':{version:'2.4.0',peerDependencies:{peer:'>=5',unused:'*'},peerDependenciesMeta:{unused:{optional:true}}},
    'node_modules/exact':{version:'3.0.0'},
    'node_modules/native':{version:'4.1.0',optional:true},
    'node_modules/peer':{version:'5.2.0'},
    'node_modules/unrelated':{version:'9.0.0'}
  }),['app'])
  assert.deepEqual(locked,{dependencies:{app:'1.0.0',peer:'5.2.0',ranged:'2.4.0'},optionalDependencies:{native:'4.1.0'},bundleDependencies:[]})
})))
test('a second version behind a range is bundled with its dependent',()=>run(Effect.gen(function*(){
  const packages={
    'node_modules/app':{version:'1.0.0',dependencies:{shared:'^2.0.0',old:'^1.0.0'}},
    'node_modules/old':{version:'1.3.0',dependencies:{shared:'^1.0.0'}},
    'node_modules/old/node_modules/shared':{version:'1.9.0'},
    'node_modules/shared':{version:'2.1.0'}
  }
  const locked=yield* lockInstaller(yield* lock(packages),['app'])
  assert.deepEqual(locked,{dependencies:{app:'1.0.0',old:'1.3.0',shared:'2.1.0'},optionalDependencies:{},bundleDependencies:['old']})
  yield* rejects(lockInstaller(yield* lock({...packages,
    'node_modules/app':{version:'1.0.0',dependencies:{shared:'^2.0.0',parent:'1.0.0'}},
    'node_modules/parent':{version:'1.0.0',dependencies:{old:'1.3.0'}},
    'node_modules/parent/node_modules/old':{version:'1.3.0',dependencies:{shared:'^1.0.0'}},
    'node_modules/parent/node_modules/shared':{version:'1.9.0'}
  }),['app']),/Cannot lock shared/)
})))
test('missing packages, workspace links and aliases cannot be locked',()=>run(Effect.gen(function*(){
  yield* rejects(lockInstaller(yield* lock({}),['app']),/registry package/)
  yield* rejects(lockInstaller(yield* lock({'node_modules/app':{link:true}}),['app']),/registry package/)
  yield* rejects(lockInstaller(yield* lock({'node_modules/app':{version:'1.0.0',name:'other'}}),['app']),/registry package/)
  yield* rejects(lockInstaller(yield* lock({'node_modules/app':{version:'1.0.0',dependencies:{gone:'^1.0.0'}}}),['app']),/no gone/)
})))
test('the checked-in lockfile can pin the published installer',()=>run(Effect.gen(function*(){
  const source=JSON.parse(yield* step(()=>readFile('package-lock.json','utf8')))
  const locked=yield* lockInstaller(yield* S.decodeUnknownEffect(lockfile)(source),runtimePackages)
  for(const version of Object.values({...locked.dependencies,...locked.optionalDependencies}))assert.match(version,/^\d+\.\d+\.\d+/)
  const staged=stagingLock(source,{name:'branchline-installer',version:'0.0.0',...locked})
  assert.equal(staged.packages['node_modules/effect'],source.packages['node_modules/effect'])
  assert.ok(!Object.keys(staged.packages).some(path=>path==='cloudflare'||path==='node_modules/branchline-worker'))
})))
