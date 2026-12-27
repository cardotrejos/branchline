import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {readFileSync} from 'node:fs'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {buildCandidate} from '../scripts/candidate.ts'
import {capture,io} from '../scripts/runtime.ts'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {strict} from '../shared/model.ts'
import {branchRequest,checkBranch,ticket} from '../shared/pipeline.ts'
import {createEngine} from '../shared/engine.ts'
import {planFor,targets,graphText,triggerFor} from '../scripts/agent.ts'
import {run,rejects} from './runtime.ts'

const engine=createEngine(new WebAssembly.Module(readFileSync('shared/engine.wasm')))
test('worktree target names close over Blood dependencies and stay bounded',()=>run(Effect.gen(function*(){
  const small=planFor(engine,yield* targets(['test','--json']))
  assert.deepEqual(small.map(s=>s.id),['blood','unit'])
  assert.deepEqual(planFor(engine,yield* targets(['types','build'])).map(s=>s.id),['blood','types','unit','build'])
  assert.equal(planFor(engine,yield* targets([])).length,6)
  assert.match(graphText(small,'mermaid'),/step_blood --> step_unit/)
  assert.match(graphText(small,'dot'),/step_blood -> step_unit/)
  yield* rejects(targets(['publish']),/Unknown goal/)
  assert.equal(triggerFor(engine,'push','main').result,'production')
  assert.equal(triggerFor(engine,'push','topic').result,'ignored')
  assert.equal(triggerFor(engine,'request','topic').result,'checks')
  assert.equal(triggerFor(engine,'request','main').result,'ignored')
  assert.equal(triggerFor(engine,'pull_request','topic').result,'ignored')
})))
test('the branch path accepts one exact commit and never grants a promotion',()=>{
  for(const ref of ['main','HEAD','refs/heads/dev','dev^','-x','*','a/.b','ok/../b','bad.lock/x','a/','x'.repeat(181)])
    assert.equal(S.is(checkBranch)(ref),false,ref)
  const branch='feat/small-build',sha='b'.repeat(40)
  assert.ok(S.is(checkBranch)(branch))
  assert.throws(()=>S.decodeUnknownSync(branchRequest,strict)({branch,sha,deploy:true}))
  assert.throws(()=>S.decodeUnknownSync(ticket,strict)({id:'cloud-'+'0'.repeat(36),branch:'main',sha}))
  const facts={checks:true,trusted:true,current:true,active:true,verified:true}
  assert.equal(engine.release('finish',facts,63),'checked')
  assert.equal(engine.release('finish',{...facts,current:false},63),'supersede')
  for(let mask=0;mask<64;mask++){
    assert.equal(engine.release('promote',facts,mask),'reject')
    assert.equal(engine.release('record',facts,mask),'reject')
    if(mask!==63)assert.equal(engine.release('finish',facts,mask),'reject')
  }
})

test('a native queue preview pins order and refuses stale results without updating Git',()=>run(Effect.scoped(Effect.gen(function*(){
  const cwd=yield* Effect.acquireRelease(io(()=>mkdtemp(join(tmpdir(),'branchline-refs-'))),
    dir=>io(()=>rm(dir,{recursive:true,force:true})).pipe(Effect.orDie))
  const git=(...args:string[])=>capture('git',['-c','user.name=Fixture','-c','user.email=ci@branchline.invalid',
    '-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','-C',cwd,...args]).pipe(Effect.map(s=>s.trim()))
  const commit=Effect.fn('candidate.add')(function*(path:string,text:string){
    yield* io(()=>writeFile(join(cwd,path),text+'\n'))
    yield* git('add','--',path)
    yield* git('commit','-qm',text)
    return yield* git('rev-parse','HEAD')
  })
  const options={cwd,base:'main',names:['a','b'],policy:'a'.repeat(64)}
  yield* git('init','--quiet','--initial-branch=main','--template=')
  const base=yield* commit('file with space','original')
  yield* git('checkout','-qb','a')
  yield* commit('file with space','first change')
  yield* git('checkout','-qb','b','main')
  const b=yield* commit('second','second change')
  yield* git('checkout','-qb','clash','main')
  yield* commit('file with space','conflict with A')
  yield* git('checkout','-q','main')
  yield* io(()=>writeFile(join(cwd,'untracked'),'leave me here'))
  const refs=yield* git('show-ref'),objects=yield* git('count-objects','-v')
  const both=yield* buildCandidate(engine,options)
  assert.equal(both.base.sha,base)
  assert.equal(both.outcome,'clean')
  assert.equal(both.steps[1].onto,both.steps[0].commit)
  assert.ok(both.candidate&&both.tree&&both.requiresChecks&&!both.changesRefs)
  const replay=yield* buildCandidate(engine,{...options,expect:both.generation})
  assert.equal(replay.candidate,both.candidate)
  const onlyB=yield* buildCandidate(engine,{...options,exclude:['a']})
  assert.equal(onlyB.steps[0].onto,base)
  assert.equal(onlyB.steps[0].sha,b)
  assert.notEqual(onlyB.candidate,both.candidate)
  assert.notEqual(onlyB.tree,both.tree)
  assert.notEqual(onlyB.generation,both.generation)
  assert.equal(onlyB.tree,yield* git('rev-parse','b^{tree}'))
  const conflict=yield* buildCandidate(engine,{...options,names:['a','clash','b']})
  assert.deepEqual(conflict.steps.map(s=>s.state),['combined','conflict','blocked'])
  assert.deepEqual(conflict.steps[1].paths,['file with space'])
  assert.equal(conflict.candidate,null)
  const policy=yield* buildCandidate(engine,{...options,expect:both.generation,policy:'b'.repeat(64)})
  assert.equal(policy.outcome,'stale')
  assert.equal(yield* git('show-ref'),refs)
  assert.equal(yield* git('count-objects','-v'),objects)
  assert.equal(yield* git('status','--porcelain'),'?? untracked')
  yield* commit('base','advance main')
  const moved=yield* buildCandidate(engine,{...options,expect:both.generation,previous:both})
  assert.deepEqual(moved.changes,['main'])
  assert.equal(moved.outcome,'stale')
  assert.equal(moved.candidate,null)
  yield* git('checkout','-q','b')
  yield* git('rebase','main')
  const rebased=yield* buildCandidate(engine,{...options,previous:moved})
  assert.deepEqual(rebased.changes,['b'])
  assert.equal(rebased.previous?.heads[1].sha,b)
  assert.equal(rebased.steps[1].sha,yield* git('rev-parse','HEAD'))
  assert.equal(rebased.deployment,'disabled')
  yield* rejects(buildCandidate(engine,{...options,names:['main']}),/distinct/)
  yield* rejects(buildCandidate(engine,{...options,names:['--all']}),/distinct/)
  yield* rejects(buildCandidate(engine,{...options,names:['a','a']}),/distinct/)
}))))
