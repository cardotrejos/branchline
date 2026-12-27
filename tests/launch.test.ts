import * as Effect from 'effect/Effect'
import {run,step} from './runtime.ts'
import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {createConnection} from 'node:net'
import {once} from 'node:events'
import {launchForm} from '../scripts/launch.ts'

test('the launcher serves one form and closes a speculative browser socket',{timeout:5000},()=>run(Effect.scoped(Effect.gen(function*(){
  const code='local-test-value'
  const {server,link}=yield* Effect.acquireRelease(launchForm('https://example.invalid',code),
    form=>Effect.sync(()=>{form.server.close();form.server.closeAllConnections()}))
  const url=new URL(link)
  const spare=yield* Effect.acquireRelease(Effect.sync(()=>createConnection(Number(url.port),url.hostname)),s=>Effect.sync(()=>s.destroy()))
  yield* step(signal=>once(spare,'connect',{signal}))
  assert.equal(url.hostname,'127.0.0.1')
  assert.equal(link.includes(code),false)
  const [,,res]=yield* Effect.all([
    step(signal=>once(server,'close',{signal})),step(signal=>once(spare,'close',{signal})),step(signal=>fetch(link,{signal}))
  ],{concurrency:3})
  assert.equal(res.status,200)
  assert.equal(res.headers.get('cache-control'),'no-store')
  assert.match(yield* step(()=>res.text()),/form method="POST" action="https:\/\/example\.invalid\/auth\/launch"/)
  assert.equal(server.listening,false)
}))))
