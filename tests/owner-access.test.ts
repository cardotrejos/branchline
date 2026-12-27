import * as Effect from 'effect/Effect'
import {strict as assert} from 'node:assert'
import {test} from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import type {AdmissionRows} from '../worker/auth-admission.ts'
import {activeSession,endOtherSessions,endSession,listAccess,markVerified,recentlyVerified,removePasskey,verificationWindow} from '../worker/owner-access.ts'
import {run} from './runtime.ts'

const fixture=Effect.acquireRelease(Effect.sync(()=>{
  const database=new DatabaseSync(':memory:')
  database.exec('CREATE TABLE tokens(id TEXT PRIMARY KEY,kind TEXT NOT NULL,expires INTEGER NOT NULL)')
  database.exec('CREATE TABLE passkeys(id TEXT PRIMARY KEY,material TEXT NOT NULL,uses INTEGER NOT NULL,created INTEGER NOT NULL)')
  database.exec('CREATE TABLE passkey_use(id TEXT PRIMARY KEY,at INTEGER NOT NULL)')
  const rows:AdmissionRows=(statement,...values)=>database.prepare(statement).all(...values)
  const session=(id:string,expires=1_000_000_000)=>rows('INSERT INTO tokens VALUES(?,?,?)',id,'session',expires)
  const passkey=(id:string,created=1)=>rows('INSERT INTO passkeys VALUES(?,?,?,?)',id,'private-material',0,created)
  return {database,rows,session,passkey}
}),value=>Effect.sync(()=>value.database.close()))
const now=1_000_000

test('verification belongs to one session, expires and can be renewed',()=>run(Effect.scoped(Effect.gen(function*(){
  const {rows,session}=yield* fixture
  session('mine');session('other')
  assert.equal(recentlyVerified(rows,'mine',now),false)
  markVerified(rows,'mine',now)
  assert.equal(recentlyVerified(rows,'mine',now+verificationWindow-1),true)
  assert.equal(recentlyVerified(rows,'mine',now+verificationWindow),false)
  assert.equal(recentlyVerified(rows,'other',now),false)
  markVerified(rows,'mine',now+verificationWindow)
  assert.equal(recentlyVerified(rows,'mine',now+verificationWindow+1),true)
}))))

test('a verification marker is never a session and does not outlive one',()=>run(Effect.scoped(Effect.gen(function*(){
  const {rows,session}=yield* fixture
  session('mine');session('expired',now)
  markVerified(rows,'mine',now);markVerified(rows,'expired',now)
  assert.equal(activeSession(rows,'verified:mine',now),false)
  assert.equal(recentlyVerified(rows,'expired',now),false)
  endSession(rows,'mine')
  assert.equal(activeSession(rows,'mine',now),false)
  session('mine')
  assert.equal(recentlyVerified(rows,'mine',now),false)
}))))

test('the last passkey stays unless another sign-in is proven',()=>run(Effect.scoped(Effect.gen(function*(){
  const {rows,passkey}=yield* fixture
  passkey('one',1);passkey('two',2)
  rows('INSERT INTO passkey_use VALUES(?,?)','one',now)
  assert.equal(removePasskey(rows,'unknown',true),'missing')
  assert.equal(removePasskey(rows,'one',false),'removed')
  assert.equal(rows('SELECT 1 FROM passkey_use').length,0)
  assert.equal(removePasskey(rows,'one',false),'missing')
  assert.equal(removePasskey(rows,'two',false),'last')
  assert.equal(rows('SELECT 1 FROM passkeys').length,1)
  assert.equal(removePasskey(rows,'two',true),'removed')
}))))

test('signing out other sessions keeps this one and unrelated tokens',()=>run(Effect.scoped(Effect.gen(function*(){
  const {rows,session}=yield* fixture
  for(const id of ['mine','a','b'])session(id)
  session('expired',now)
  markVerified(rows,'mine',now);markVerified(rows,'a',now)
  rows('INSERT INTO tokens VALUES(?,?,?)','recovery','code',now+1)
  rows('INSERT INTO tokens VALUES(?,?,?)','setup:used','enrolled',Number.MAX_SAFE_INTEGER)
  assert.equal(endOtherSessions(rows,'mine',now),2)
  assert.equal(recentlyVerified(rows,'mine',now),true)
  assert.equal(recentlyVerified(rows,'a',now),false)
  assert.deepEqual(rows('SELECT id FROM tokens ORDER BY id').map(r=>r.id),['mine','recovery','setup:used','verified:mine'])
  assert.equal(endOtherSessions(rows,'mine',now),0)
}))))

test('the passkey list reports use and state without key material',()=>run(Effect.scoped(Effect.gen(function*(){
  const {rows,session,passkey}=yield* fixture
  session('mine');session('other');session('expired',now)
  passkey('second',2000);passkey('first',1000)
  rows('INSERT INTO passkey_use VALUES(?,?)','first',3000)
  const view=listAccess(rows,'mine',false,now)
  assert.deepEqual(view,{verified:false,removable:true,otherSessions:1,passkeys:[
    {id:'first',created:'1970-01-01T00:00:01.000Z',lastUsed:'1970-01-01T00:00:03.000Z'},
    {id:'second',created:'1970-01-01T00:00:02.000Z',lastUsed:null}]})
  removePasskey(rows,'first',false)
  assert.equal(listAccess(rows,'mine',false,now).removable,false)
  assert.equal(listAccess(rows,'mine',true,now).removable,true)
}))))
