import {strict as assert} from 'node:assert'
import {test} from 'node:test'
import * as Effect from 'effect/Effect'
import {projectCommandDetail} from '../worker/project-output.ts'
import {run} from './runtime.ts'

const labels=new Map([['Unit tests failed (exit 1).','Unit tests'],['Types failed (exit 2).','Type checks']])
const failure=(stdout:string)=>projectCommandDetail('npm run check',{ok:false,code:1,stdout},labels)

test('a failed command identifies the last known check without retaining log lines',()=>run(Effect.sync(()=>{
  const output=['Unit tests failed (exit 1).','src/private.ts(3,2): error TS2345: customer data',
    'Types failed (exit 2).','Unexpected secret failed (exit 2).','error: script "check" exited with code 1']
  assert.equal(failure(output.join('\r\n')),'Command exited with code 1. npm run check · Type checks · TS2345')
  assert.equal(failure('Token=secret\nUnhandled error\nUnknown suite failed (exit 1).'),
    'Command exited with code 1. npm run check')
})))

test('Bun counts and a timeout survive the summary without test names or source',()=>run(Effect.sync(()=>{
  const output='(fail) private name\n  ^ this test timed out after 5000ms.\n  31 pass\n  1 skip\n  1 fail\nUnit tests failed (exit 1).\n'
  assert.equal(failure(output),'Command exited with code 1. npm run check · Unit tests · Test timeout · 31 pass · 1 skip · 1 fail')
  assert.equal(projectCommandDetail('npm test',{ok:true,code:0,stdout:output},labels),'npm test · 31 pass · 1 skip · 1 fail')
})))

test('only a bounded tail contributes and the command stays within the job limit',()=>run(Effect.sync(()=>{
  assert.equal(failure('Unit tests failed (exit 1).\n'+'x'.repeat(9000)+'\n# pass 2\n# fail 1\n'+
    '123456789012345 fail\nERR_PNPM_'+'X'.repeat(100)),'Command exited with code 1. npm run check · # pass 2 · # fail 1')
  assert.ok(projectCommandDetail('x'.repeat(600),{ok:false,code:127,stdout:'1 fail'}).length<=500)
})))
