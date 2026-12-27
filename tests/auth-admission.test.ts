import * as Effect from 'effect/Effect'
import {strict as assert} from 'node:assert'
import {test} from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {AdmissionDenied,admitAnonymous,requesterKey,type AdmissionRows,type SignInMethod} from '../worker/auth-admission.ts'
import {run} from './runtime.ts'

const fixture=Effect.acquireRelease(Effect.sync(()=>{
  const database=new DatabaseSync(':memory:')
  database.exec('CREATE TABLE tokens(id TEXT PRIMARY KEY,kind TEXT NOT NULL,expires INTEGER NOT NULL)')
  const rows:AdmissionRows=(statement,...values)=>database.prepare(statement).all(...values)
  let sequence=0
  const start=(method:SignInMethod,requester:string,now=1000)=>{
    database.exec('BEGIN')
    try{
      const id='challenge-'+sequence++
      admitAnonymous(rows,method,requester,id,method==='passkey'?'authentication':'login:/settings',now)
      database.exec('COMMIT')
      return id
    }catch(error){database.exec('ROLLBACK');throw error}
  }
  return {database,rows,start}
}),value=>Effect.sync(()=>value.database.close()))

for(const method of ['passkey','github'] as const){
  test(method+' sign-in starts from one requester preserve another requester and existing state',()=>run(Effect.scoped(Effect.gen(function*(){
    const {rows,start}=yield* fixture
    rows('INSERT INTO tokens VALUES(?,?,?)','existing-owner-session','session',1_000_000)
    rows('INSERT INTO tokens VALUES(?,?,?)','recovery-code','code',1_000_000)
    const issued:string[]=[]
    for(let n=0;n<160;n++){
      try{issued.push(start(method,'visitor'))}catch(error){assert.ok(error instanceof AdmissionDenied)}
    }
    assert.doesNotThrow(()=>start(method,'owner'))
    assert.equal(issued.length,24)
    assert.equal(rows('SELECT 1 FROM tokens WHERE id=?',issued[0]).length,1)
    assert.equal(rows("SELECT 1 FROM tokens WHERE kind IN ('session','code')").length,2)
  }))))

  test(method+' consumed or canceled starts do not refund the issuance budget',()=>run(Effect.scoped(Effect.gen(function*(){
    const {rows,start}=yield* fixture
    for(let n=0;n<24;n++)rows('DELETE FROM tokens WHERE id=?',start(method,'visitor'))
    assert.throws(()=>start(method,'visitor'),AdmissionDenied)
    assert.doesNotThrow(()=>start(method,'other'))
  }))))

  test(method+' several busy networks cannot lock out a newcomer or cancel its challenge',()=>run(Effect.scoped(Effect.gen(function*(){
    const {rows,start}=yield* fixture
    const limit=method==='passkey'?100:128
    const flood=()=>{
      for(let n=0;n<8*24;n++){
        try{start(method,'visitor-'+n%8)}catch(error){assert.ok(error instanceof AdmissionDenied)}
      }
    }
    flood()
    const owner=start(method,'owner')
    flood()
    assert.equal(rows('SELECT 1 FROM tokens WHERE id=?',owner).length,1)
    assert.equal(Number(rows('SELECT COUNT(*) AS n FROM tokens')[0].n),limit*2)
  }))))

  test(method+' global storage stays bounded across distinct requesters and recovers after expiry',()=>run(Effect.scoped(Effect.gen(function*(){
    const {rows,start}=yield* fixture
    const limit=method==='passkey'?100:128,ttl=method==='passkey'?120_000:600_000
    const issued=Array.from({length:limit},(_,n)=>start(method,'requester-'+n))
    // A newcomer replaces the oldest attempt. A network that already holds as
    // many attempts as any other has to wait instead.
    const newest=start(method,'another')
    assert.equal(rows('SELECT 1 FROM tokens WHERE id IN (?,?)',issued[0],'start:'+issued[0]).length,0)
    assert.equal(rows('SELECT 1 FROM tokens WHERE id IN (?,?)',issued[1],newest).length,2)
    assert.throws(()=>start(method,'another'),AdmissionDenied)
    assert.equal(Number(rows('SELECT COUNT(*) AS n FROM tokens')[0].n),limit*2)
    assert.doesNotThrow(()=>start(method,'requester-0',1000+ttl))
    assert.equal(Number(rows('SELECT COUNT(*) AS n FROM tokens')[0].n),2)
  }))))

  test(method+' retains the global bound for pending challenges issued before the upgrade',()=>run(Effect.scoped(Effect.gen(function*(){
    const {rows,start}=yield* fixture
    const limit=method==='passkey'?100:128
    for(let n=0;n<limit;n++)rows('INSERT INTO tokens VALUES(?,?,?)','legacy-'+n,
      method==='passkey'?'authentication':'login:/settings',1_000_000)
    assert.throws(()=>start(method,'owner'),AdmissionDenied)
    assert.equal(Number(rows('SELECT COUNT(*) AS n FROM tokens')[0].n),limit)
  }))))
}

test('sign-in methods have separate budgets and rejected requests do not extend expiry',()=>run(Effect.scoped(Effect.gen(function*(){
  const {rows,start}=yield* fixture
  for(let n=0;n<24;n++)start('passkey','visitor')
  assert.doesNotThrow(()=>start('github','visitor'))
  assert.throws(()=>start('passkey','visitor',120_999),AdmissionDenied)
  assert.doesNotThrow(()=>start('passkey','visitor',121_000))
  assert.equal(rows("SELECT 1 FROM tokens WHERE kind GLOB 'login:*'").length,1)
}))))

test('cookie and forwarded-header rotation cannot change a Cloudflare requester key',()=>run(Effect.gen(function*(){
  const request=(ip?:string,extra:Record<string,string>={})=>new Request('https://studio.example/api/auth/start',{
    headers:{...(ip?{'CF-Connecting-IP':ip}:{}),...extra}
  })
  const key=yield* requesterKey(request('192.0.2.1'))
  const rotated=yield* requesterKey(request('192.0.2.1',{Cookie:'browser=changed','X-Forwarded-For':'198.51.100.3','X-Real-IP':'198.51.100.4'}))
  assert.equal(rotated,key)
  assert.notEqual(yield* requesterKey(request('192.0.2.2')),key)
  assert.equal(yield* requesterKey(request()),yield* requesterKey(request(undefined,{'X-Forwarded-For':'198.51.100.3'})))
  assert.equal(yield* requesterKey(request('2001:db8:1234:5678::1')),yield* requesterKey(request('2001:0db8:1234:5678:ffff::2')))
  // One subscriber can hold a whole /48, so its subnets are not new visitors.
  assert.equal(yield* requesterKey(request('2001:db8:1234:5679::1')),yield* requesterKey(request('2001:db8:1234:5678::1')))
  assert.equal(yield* requesterKey(request('2001:db8:1234::1')),yield* requesterKey(request('2001:db8:1234:5678::1')))
  assert.notEqual(yield* requesterKey(request('2001:db8:1235:5678::1')),yield* requesterKey(request('2001:db8:1234:5678::1')))
  assert.equal(yield* requesterKey(request('invalid')),yield* requesterKey(request()))
})))

test('a failed durable insert rolls back the issuance budget with its challenge',()=>run(Effect.scoped(Effect.gen(function*(){
  const {rows,start}=yield* fixture
  rows('INSERT INTO tokens VALUES(?,?,?)','challenge-0','session',1_000_000)
  assert.throws(()=>start('passkey','owner'),/UNIQUE/)
  assert.equal(Number(rows('SELECT COUNT(*) AS n FROM tokens')[0].n),1)
  assert.doesNotThrow(()=>start('passkey','owner'))
  assert.equal(Number(rows('SELECT COUNT(*) AS n FROM tokens')[0].n),3)
}))))
