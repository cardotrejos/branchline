import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {strict as assert} from 'node:assert'
import {mkdtemp,readdir,rm} from 'node:fs/promises'
import {DatabaseSync} from 'node:sqlite'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {passkeyAccess,sessionsEnded} from '../shared/connection.ts'
import {strict} from '../shared/model.ts'
import {localServer} from './local-server.ts'
import {suite,step} from './runtime.ts'

// Drive the packaged Worker over HTTP. Its clock cannot be moved, so lapse a
// verification by editing the disposable database while the server is stopped.
suite(Effect.scoped(Effect.gen(function*(){
  const home=yield* Effect.acquireRelease(step(()=>mkdtemp(join(tmpdir(),'branchline-passkeys-'))),
    dir=>step(()=>rm(dir,{force:true,recursive:true,maxRetries:3})).pipe(Effect.orDie))
  const state=join(home,'state')
  const edit=Effect.fn('test.editStorage')(function*(change:(database:DatabaseSync)=>void){
    const files=(yield* step(()=>readdir(state,{recursive:true}))).filter(f=>f.endsWith('.sqlite'))
    let found=0
    for(const file of files){
      const database=new DatabaseSync(join(state,file))
      try{
        if(database.prepare("SELECT 1 FROM sqlite_master WHERE name='passkeys'").get()){found++;change(database)}
      }finally{database.close()}
    }
    assert.equal(found,1)
  })
  const session=yield* Effect.scoped(Effect.gen(function*(){
    const {request,login}=yield* localServer(home,state)
    for(const path of ['register','confirm','remove','revoke','verify','verify/start'])
      assert.equal((yield* request('auth/'+path,{})).status,401,path)
    assert.equal((yield* request('passkeys')).status,401)
    const cookie=yield* login()
    // A new sign-in is itself a verification.
    assert.equal((yield* request('auth/register',{})).status,200)
    assert.equal((yield* request('auth/verify/start',{})).status,409)
    return cookie
  }))
  yield* edit(database=>{
    assert.equal(database.prepare("DELETE FROM tokens WHERE kind='verified'").run().changes,1)
    for(const id of ['first','second'])database.prepare('INSERT INTO passkeys VALUES(?,?,?,?)').run(id,'c2VjcmV0LW1hdGVyaWFs',0,id==='first'?1:2)
  })
  const {origin,request,login,admin}=yield* localServer(home,state)
  const as=(cookie:string,path:string,payload?:unknown)=>step(signal=>fetch(origin+'/api/'+path,{signal,
    method:payload===undefined?'GET':'POST',body:payload===undefined?undefined:JSON.stringify(payload),
    headers:{'X-Branchline':'1','Content-Type':'application/json',Origin:origin,Cookie:cookie}}))
  const access=(cookie=session)=>as(cookie,'passkeys').pipe(Effect.flatMap(r=>step(()=>r.text())),
    Effect.tap(raw=>Effect.sync(()=>assert.ok(!raw.includes('c2VjcmV0')))),
    Effect.flatMap(raw=>S.decodeUnknownEffect(passkeyAccess,strict)(JSON.parse(raw))))
  const status=(path:string,payload:unknown,cookie=session)=>as(cookie,path,payload).pipe(Effect.map(r=>r.status))

  assert.equal((yield* as(session,'workspace')).status,200)
  assert.equal((yield* access()).verified,false)
  assert.equal(yield* status('auth/register',{}),403)
  assert.equal(yield* status('auth/remove',{id:'first'}),403)
  assert.equal(yield* status('auth/verify',{code:'x'.repeat(24)}),401)
  assert.equal(yield* status('auth/verify',{}),401)
  // An anonymous sign-in challenge cannot stand in for this session's own.
  const anonymous=yield* request('auth/start',{},false).pipe(Effect.flatMap(r=>step(()=>r.json() as Promise<{challenge:string}>)))
  assert.equal(yield* status('auth/verify',{challenge:anonymous.challenge,response:{id:'first'}}),401)
  assert.equal(yield* status('auth/register',{}),403)
  const ticket=yield* admin<{code:string}>(origin,'/admin/ticket')
  assert.equal(yield* status('auth/verify',ticket),200)
  assert.equal(yield* status('auth/verify',ticket),401)
  assert.equal((yield* access()).verified,true)
  assert.equal(yield* status('auth/register',{}),200)
  console.log('An older session must verify again before it can add or remove a passkey.')

  assert.deepEqual((yield* access()).passkeys.map(p=>p.id),['first','second'])
  assert.equal(yield* status('auth/remove',{id:'unknown'}),404)
  assert.equal(yield* status('auth/remove',{id:'first',extra:true}),400)
  // Two tabs racing to remove different passkeys must leave one behind.
  const race=yield* Effect.all([status('auth/remove',{id:'first'}),status('auth/remove',{id:'second'})],{concurrency:2})
  assert.deepEqual(race.sort(),[200,409])
  const left=yield* access()
  assert.equal(left.passkeys.length,1)
  assert.equal(left.removable,false)
  assert.equal(yield* status('auth/remove',{id:left.passkeys[0].id}),409)
  console.log('Passkey removal always leaves a way back in.')

  const other=yield* login()
  const third=yield* login()
  assert.equal((yield* access()).otherSessions,2)
  const ended=yield* as(session,'auth/revoke',{}).pipe(Effect.flatMap(r=>step(()=>r.json())),
    Effect.flatMap(S.decodeUnknownEffect(sessionsEnded,strict)))
  assert.equal(ended.ended,2)
  for(const cookie of [other,third]){
    assert.equal((yield* as(cookie,'workspace')).status,401)
    assert.equal(yield* status('auth/register',{},cookie),401)
  }
  assert.equal((yield* as(session,'workspace')).status,200)
  assert.equal((yield* access()).otherSessions,0)
  yield* login()
  assert.equal((yield* access()).otherSessions,1)
  console.log('Signing out other sessions ends each of them and keeps this one.')
})).pipe(Effect.timeout('90 seconds')))
