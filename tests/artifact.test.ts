import {run,step} from './runtime.ts'
import * as Effect from 'effect/Effect'
import {strict as assert} from 'node:assert'
import {test} from 'node:test'
import {mkdtemp,writeFile,mkdir,rename,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {assetDigest} from '../scripts/artifact.ts'

test('a reused build requires the original file paths and bytes',()=>run(Effect.gen(function*(){
  let previous=''
  yield* Effect.acquireUseRelease(step(()=>mkdtemp(join(tmpdir(),'branchline-assets-'))),dir=>Effect.gen(function*(){
    previous=dir
    assert.equal(yield* assetDigest(dir),undefined)
    yield* step(()=>mkdir(join(dir,'assets')))
    const path=join(dir,'assets','bundle.js')
    yield* step(()=>writeFile(path,'alpha'))
    const original=yield* assetDigest(dir)
    assert.match(original!,/^[a-f0-9]{64}$/)
    yield* step(()=>writeFile(path,'other'))
    assert.notEqual(yield* assetDigest(dir),original)
    yield* step(()=>writeFile(path,'alpha'))
    assert.equal(yield* assetDigest(dir),original)
    yield* step(()=>rename(path,join(dir,'assets','renamed.js')))
    assert.notEqual(yield* assetDigest(dir),original)
  }),dir=>step(()=>rm(dir,{recursive:true,force:true})).pipe(Effect.orDie))
  assert.equal(yield* assetDigest(previous),undefined)
})))
