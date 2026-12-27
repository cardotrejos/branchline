import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {readFileSync} from 'node:fs'
import {createEngine,type WatchGoal} from '../shared/engine.ts'
import {githubClient,type Transport} from '../scripts/watch-api.ts'
import {frames} from '../scripts/watch-stream.ts'
import {parseWatch,watchPull} from '../scripts/watch.ts'
import {run,rejects} from './runtime.ts'

const engine=createEngine(new WebAssembly.Module(readFileSync('shared/engine.wasm')))
const head='a'.repeat(40),other='b'.repeat(40)
const base='https://api.github.com'
const owner={login:'me',id:8,type:'User'},repo={id:10,full_name:'me/demo',owner}
const resource='https://github.com/me/demo/pull/42'
const event='com.github.pull_request.check_suite.status.changed.v1'
const data='id: 1\r\nevent: '+event+'\r\ndata: {"type":"'+event+'","data":{"conclusion":"success","api_url":"https://other.invalid/"}}\r\n\r\n'
const bytes=(s:string)=>new TextEncoder().encode(s)
const end=(outcome:string)=>'event: github.stream.end\ndata: {"data":{"outcome":"'+outcome+'"}}\n\n'
type State={sha?:string;checks?:string[];legacy?:string;reviews?:string[];merged?:boolean;closed?:boolean;foreign?:boolean}
function fixture(snapshots:State[],status=201,streams:string[][]=[[data]],foreign=false){
  let index=-1,opened=0
  const log:string[]=[],rows:string[]=[],notices:string[]=[]
  const send:Transport=(url,init)=>Effect.sync(()=>{
    assert.equal(new URL(url).origin,base)
    assert.equal(init.redirect,'error')
    const path=new URL(url).pathname
    log.push(init.method+' '+path)
    const state=()=>snapshots[Math.min(index,snapshots.length-1)]
    if(path==='/user')return Response.json(owner)
    if(path==='/event-subscriptions'){
      const body=JSON.parse(String(init.body))
      assert.equal(init.method,'POST')
      assert.equal(body.resource_url,resource)
      assert.ok(body.event_types.includes(event))
      return Response.json({resource_url:resource,events_url:(foreign?'https://other.invalid':base)+'/event-subscriptions/abc/events'},{status})
    }
    if(path==='/event-subscriptions/abc/events'){
      const pieces=streams[opened++]??[]
      return new Response(new ReadableStream({
        start(controller){for(const piece of pieces)controller.enqueue(bytes(piece))},
        cancel(){log.push('cancel')}
      }),{headers:{'content-type':'text/event-stream; charset=utf-8'}})
    }
    if(path==='/event-subscriptions/abc'){
      assert.equal(init.method,'DELETE')
      return new Response(null,{status:204})
    }
    if(path==='/repos/me/demo/pulls/42'){
      index++
      const s=state()
      return Response.json({id:7,number:42,head:{sha:s.sha??head},draft:false,mergeable:true,
        state:s.closed||s.merged?'closed':'open',merged:!!s.merged,base:{repo:s.foreign?{...repo,owner:{...owner,id:9}}:repo}})
    }
    const s=state()
    if(path.endsWith('/reviews'))return Response.json((s.reviews??[]).map((v,i)=>({
      id:i+1,state:'APPROVED',submitted_at:'2026-01-01T00:00:00Z',commit_id:v})))
    if(path.endsWith('/check-runs'))return Response.json({total_count:s.checks?.length??0,
      check_runs:(s.checks??[]).map((v,i)=>({id:i+1,head_sha:s.sha??head,status:v==='pending'?'queued':'completed',conclusion:v==='pending'?null:v}))})
    if(path.endsWith('/status'))return Response.json({sha:s.sha??head,repository:repo,total_count:s.legacy?1:0,
      statuses:s.legacy?[{state:s.legacy,id:99}]:[]})
    throw Error('Unexpected path '+path)
  })
  const api=githubClient(Redacted.make('fixture'),engine,send)
  const watch=(goal:WatchGoal='change',poll=false,follow=false)=>watchPull(api,
    {target:{repo:'me/demo',number:42},goal,poll,follow,json:true,interval:10_000,timeout:5000},
    line=>Effect.sync(()=>{notices.push(line)}),line=>Effect.sync(()=>{rows.push(line)}))
  return {log,rows,notices,watch}
}

test('watch validates GitHub URLs, PR shorthand, durations and mutually exclusive flags',()=>run(Effect.gen(function*(){
  for(const args of [[resource],['PR-42','-R','me/demo'],['me/demo#42'],['42','--repo','me/demo']])
    assert.deepEqual((yield* parseWatch(args)).target,{repo:'me/demo',number:42})
  for(const args of [['https://other.invalid/me/demo/pull/42'],['me/..#42'],[resource,'--follow','--until','checks'],
    [resource,'--interval','0'],[resource,'--timeout','100h'],['me/demo#0'],[resource,'--repo','other/demo']])
    yield* rejects(parseWatch(args),/GitHub|duration|Choose|repo/)
})))
test('SSE supports comments, split CRLF frames, batched hints and explicit end outcomes',()=>run(Effect.sync(()=>{
  const parse=frames()
  assert.equal(parse(bytes(': ping\n\n'+data.slice(0,17))),undefined)
  assert.equal(parse(bytes(data.slice(17)+data)),'refresh')
  assert.equal(parse(bytes(end('reconnect'))),'reconnect')
  assert.equal(parse(bytes(end('subscription_ended'))),'expired')
})))
test('stream ignores duplicate and untrusted hints, checks both suites and legacy statuses, closes before deleting',()=>run(Effect.gen(function*(){
  const waiting={checks:['success','pending']},pending={checks:['success','success'],legacy:'pending'}
  const f=fixture([{},waiting,waiting,pending,{checks:['success','success'],legacy:'failure'}],201,[[data,data,data]])
  assert.equal(yield* f.watch('checks'),2)
  assert.equal(f.rows.length,1)
  const row=JSON.parse(f.rows[0])
  assert.equal(row.source,'stream')
  assert.deepEqual(row.checks,{result:'failed',count:3,pending:0})
  assert.equal(row.exitCode,2)
  assert.deepEqual(f.log.slice(-2),['cancel','DELETE /event-subscriptions/abc'])
})))
test('post-attach snapshot closes the subscription gap and a reused subscription survives',()=>run(Effect.gen(function*(){
  const f=fixture([{}, {sha:other}],200,[[]])
  assert.equal(yield* f.watch(),1)
  assert.deepEqual(JSON.parse(f.rows[0]).changed,['head'])
  assert.equal(f.log.at(-1),'cancel')
  assert.ok(!f.log.some(x=>x.startsWith('DELETE')))
})))
test('unavailable preview falls back to REST but invalid authentication and foreign targets fail closed',()=>run(Effect.gen(function*(){
  for(const status of [403,404,422]){
    const f=fixture([{}, {merged:true}],status)
    assert.equal(yield* f.watch('merged'),1)
    assert.equal(JSON.parse(f.rows[0]).source,'poll')
    assert.ok(f.notices.some(s=>s.includes('Falling back')))
  }
  yield* rejects(fixture([{}],401).watch(),/authentication/)
  yield* rejects(fixture([{}],201,[],true).watch(),/different subscription/)
  const foreign=fixture([{foreign:true}])
  yield* rejects(foreign.watch(),/does not belong/)
  assert.equal(foreign.log.length,2)
})))
test('poll-only mode never subscribes and checks the head again before a CI result',()=>run(Effect.gen(function*(){
  const f=fixture([{checks:['success']},{sha:other,checks:['failure']}])
  assert.equal(yield* f.watch('checks',true),2)
  assert.equal(JSON.parse(f.rows[0]).head,other)
  assert.ok(f.log.every(v=>v.startsWith('GET ')))
  assert.equal(yield* fixture([{closed:true}]).watch('merged'),3)
})))
test('approval requires a new submission against the current head',()=>run(Effect.gen(function*(){
  const f=fixture([{reviews:[head]},{reviews:[head]},{reviews:[head,other]},{reviews:[head,other]},{reviews:[head,other,head]}])
  assert.equal(yield* f.watch('approval'),1)
  assert.equal(JSON.parse(f.rows[0]).review.id,3)
})))
test('on reconnect the same subscription catches up before reading another event',()=>run(Effect.gen(function*(){
  const f=fixture([{},{},{merged:true}],201,[[end('reconnect')],[]])
  assert.equal(yield* f.watch('merged'),1)
  assert.equal(f.log.filter(x=>x.startsWith('POST')).length,1)
  assert.equal(f.log.filter(x=>x.endsWith('/events')).length,2)
})))
test('interruption cleans up an idle stream and follow emits only distinct observations',()=>run(Effect.gen(function*(){
  const f=fixture([{},{},{},{sha:other}],201,[[data,data,data]])
  yield* f.watch('change',false,true).pipe(Effect.timeoutOption(300))
  assert.equal(f.rows.length,2)
  assert.deepEqual(f.log.slice(-2),['cancel','DELETE /event-subscriptions/abc'])
})))
