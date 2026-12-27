import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {strict as assert} from 'node:assert'
import {appRegistration,githubAccess,githubAuthorization,passkeyAccess,signInMethods} from '../shared/connection.ts'
import {strict} from '../shared/model.ts'
import {githubProvider,owner} from './github-provider.ts'
import {localServer} from './local-server.ts'
import {suite,step} from './runtime.ts'

// Drive both registrations through public HTTP. Only the original owner
// session can bind an identity provider. Login itself starts signed out.
suite(Effect.scoped(Effect.gen(function*(){
  const {settings,calls,state,authorize,privateFields}=yield* githubProvider()
  const {origin,request,login,admin}=yield* localServer(undefined,undefined,settings)
  const methods=()=>request('auth/methods',undefined,false).pipe(Effect.flatMap(r=>step(()=>r.json())),
    Effect.flatMap(S.decodeUnknownEffect(signInMethods,strict)))
  const info=()=>request('github/sign-in').pipe(Effect.flatMap(r=>step(()=>r.json())),
    Effect.flatMap(S.decodeUnknownEffect(githubAccess,strict)))
  const recovery=()=>request('passkeys').pipe(Effect.flatMap(r=>step(()=>r.json())),
    Effect.flatMap(S.decodeUnknownEffect(passkeyAccess,strict)),Effect.map(({github,removable})=>({github,removable})))
  const visit=(url:string,cookie='')=>step(signal=>fetch(url,{signal,headers:{Cookie:cookie},redirect:'manual'}))
  const registers='github/sign-in/register'
  const setup=Effect.fn('test.appRegistration')(function*(identity:boolean){
    const res=yield* request(identity?registers:'github/register',identity?{}:{owner:'sample'})
    assert.equal(res.status,200)
    const data=yield* S.decodeUnknownEffect(appRegistration,strict)(yield* step(()=>res.json()))
    const manifest=JSON.parse(data.manifest)
    if(identity){
      assert.equal(manifest.public,false)
      assert.deepEqual(manifest.default_permissions,{})
      assert.deepEqual(manifest.default_events,[])
      assert.deepEqual(manifest.hook_attributes,{url:origin+'/github/sign-in/inactive',active:false})
      assert.deepEqual(manifest.callback_urls,[origin+'/github/sign-in/callback'])
      assert.equal(manifest.request_oauth_on_install,false)
      assert.equal(manifest.redirect_url,origin+'/github/sign-in/registered')
    }
    privateFields(data)
    const code=identity?'login-setup-code':'temporary-code'
    return {callback:manifest.redirect_url+'?code='+code+'&state='+data.state,cookie:res.headers.get('set-cookie')!.split(';')[0]}
  })
  assert.deepEqual(yield* methods(),{github:false})
  assert.equal((yield* request(registers,{},false)).status,401)
  assert.equal((yield* request('github/sign-in',undefined,false)).status,401)
  assert.equal((yield* request('auth/github',{next:'/'},false)).status,409)
  const original=yield* login()
  assert.equal((yield* request(registers,{})).status,409)
  const sync=yield* setup(false)
  assert.equal((yield* visit(sync.callback,sync.cookie)).status,303)
  const wrong=yield* setup(true)
  assert.equal((yield* visit(wrong.callback)).status,403)
  assert.equal((yield* visit(wrong.callback.replace('/sign-in/registered','/callback'),wrong.cookie)).status,403)
  assert.equal(calls.loginConversions,0)
  state.signInOwner.id=999
  assert.equal((yield* visit(wrong.callback,wrong.cookie)).status,403)
  state.signInOwner={...owner}
  state.loginGrants={contents:'read'}
  const grants=yield* setup(true)
  assert.equal((yield* visit(grants.callback,grants.cookie)).status,403)
  assert.equal((yield* methods()).github,false)
  state.loginGrants={metadata:'read'}
  const reg=yield* setup(true)
  const complete=yield* visit(reg.callback,reg.cookie)
  assert.equal(complete.status,303)
  assert.equal(complete.headers.get('location'),'/settings#workspace-access')
  assert.equal((yield* visit(reg.callback,reg.cookie)).status,403)
  assert.equal((yield* request(registers,{})).status,409)
  assert.deepEqual(yield* methods(),{github:true})
  assert.deepEqual(yield* info(),{available:true,slug:'branchline-login-sample',lastUsed:null})
  console.log('Private identity registration requires the existing owner, original browser and least privilege.')

  const path='/pulls?project=gh-1#pull/gh-1/pr-gh-1-9'
  const begin=Effect.fn('test.loginStart')(function*(deny=false){
    const r=yield* request('auth/github',{next:path},false)
    assert.equal(r.status,200)
    assert.match(r.headers.get('cache-control')!,/no-store/)
    const body=yield* S.decodeUnknownEffect(githubAuthorization,strict)(yield* step(()=>r.json()))
    privateFields(body)
    assert.equal(body.authorize.includes('gh-1'),false)
    const cookie=r.headers.get('set-cookie')!
    const id=new URL(body.authorize).searchParams.get('state')
    assert.ok(cookie.startsWith('__Host-branchline-login-'+id+'='))
    assert.match(cookie,/^__Host-branchline-login-[\w-]{43}=[\w-]{43}; Secure; HttpOnly; SameSite=Lax; Path=\/; Max-Age=600/)
    return {url:authorize(body.authorize,origin,deny),cookie:cookie.split(';')[0]}
  })
  for(const next of ['https://example.test','//example.test','/\\example.test','/api/workspace','/github/webhook','/settings/../auth/launch'])
    assert.equal((yield* request('auth/github',{next},false)).status,400)
  const missing=yield* begin()
  const other=yield* begin()
  const rejected=(res:Response,reason:string)=>{
    assert.equal(res.status,303)
    assert.equal(new URL(res.headers.get('location')!).searchParams.get('signInError'),reason)
    assert.equal(res.headers.getSetCookie().some(c=>c.startsWith('__Host-branchline=')),false)
    privateFields(Object.fromEntries(res.headers))
  }
  rejected(yield* visit(missing.url),'expired')
  rejected(yield* visit(missing.url,other.cookie),'expired')
  rejected(yield* visit(missing.url+'&state=second',missing.cookie),'expired')
  assert.equal(calls.exchanges,0)
  const denied=yield* begin(true)
  const combined=[missing.cookie,denied.cookie,other.cookie].join('; ')
  const cancel=yield* visit(denied.url,combined)
  rejected(cancel,'denied')
  assert.equal(cancel.headers.getSetCookie().length,1)
  assert.ok(cancel.headers.get('set-cookie')?.startsWith(denied.cookie.split('=')[0]+'=;'))
  assert.equal(calls.exchanges,0)
  state.viewer.id=999
  rejected(yield* visit(missing.url,combined),'owner')
  assert.equal(calls.exchanges,1)
  rejected(yield* visit(missing.url,missing.cookie),'expired')
  state.viewer={...owner,type:'Organization'}
  rejected(yield* visit(other.url,combined),'owner')
  const unavailable=yield* begin()
  state.loginDown=true
  rejected(yield* visit(unavailable.url,unavailable.cookie),'provider')
  assert.equal((yield* info()).lastUsed,null)
  // A registered App that never signed the owner in is not a way back.
  assert.deepEqual(yield* recovery(),{github:true,removable:false})
  state.loginDown=false
  state.viewer={...owner,login:'renamed-owner'}
  const current=yield* begin()
  const previous=calls.exchanges
  const attempts=yield* Effect.all([visit(current.url,current.cookie),visit(current.url,current.cookie)],{concurrency:2})
  const success=attempts.find(r=>r.headers.get('location')===origin+path)!
  assert.ok(success)
  assert.equal(calls.exchanges,previous+1)
  rejected(attempts.find(r=>r!==success)!,'expired')
  assert.equal(success.headers.get('referrer-policy'),'no-referrer')
  const cookies=success.headers.getSetCookie()
  assert.equal(cookies.length,2)
  const header=cookies.find(c=>c.startsWith('__Host-branchline='))!
  assert.match(header,/; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=604800/)
  const session=header.split(';')[0]
  assert.notEqual(session,original)
  const sessionRead=()=>visit(origin+'/api/workspace',session)
  assert.equal((yield* sessionRead()).status,200)
  assert.equal((yield* visit(origin+'/api/workspace')).status,401)
  assert.ok((yield* info()).lastUsed)
  assert.deepEqual(yield* recovery(),{github:true,removable:true})
  privateFields(yield* admin(origin,'/admin/status'))
  privateFields(yield* admin(origin,'/admin/export'))
  const logout=yield* step(signal=>fetch(origin+'/api/auth/logout',{signal,method:'POST',body:'{}',
    headers:{'Content-Type':'application/json','X-Branchline':'1',Origin:origin,Cookie:session}}))
  assert.equal(logout.status,200)
  assert.equal((yield* sessionRead()).status,401)
  assert.equal((yield* visit(origin+'/api/workspace',original)).status,200)
  console.log('S256, owner ID, cancellation, private links, single-use callback, strict sessions and logout passed.')

  // Anonymous issuance must be bounded per initiator, before one visitor can
  // reserve every passkey or OAuth slot for the workspace. Completed attempts
  // above still count toward the visitor's issuance budget.
  for(const [endpoint,payload] of [['auth/start',{}],['auth/github',{next:'/'}]] as const){
    const statuses=yield* Effect.forEach(Array.from({length:40}),()=>request(endpoint,payload,false).pipe(
      Effect.map(response=>response.status)),{concurrency:1})
    assert.ok(statuses.includes(429),endpoint+' must limit a single anonymous initiator')
    assert.ok(statuses.every(status=>status===200||status===429))
  }
  // UTF-8 bytes, not JS string length, are the input budget. Stream the body
  // so Content-Length cannot reject it on behalf of the actual byte reader.
  const oversized=new TextEncoder().encode(JSON.stringify({padding:'🙂'.repeat(40_000)}))
  const streamed=yield* step(signal=>fetch(origin+'/api/auth/start',{method:'POST',signal,
    headers:{'Content-Type':'application/json','X-Branchline':'1',Origin:origin},
    body:new ReadableStream({start(controller){controller.enqueue(oversized);controller.close()}}),
    duplex:'half'} as RequestInit&{duplex:'half'}))
  assert.equal(streamed.status,413,'streamed bodies must enforce the actual UTF-8 byte budget')
  const ticket=yield* admin<{code:string}>(origin,'/admin/ticket')
  assert.equal((yield* request('auth/login',ticket,false)).status,200)
  assert.equal((yield* visit(origin+'/api/workspace',original)).status,200)
  console.log('Anonymous admission budgets, streamed byte limits and owner recovery passed.')
})).pipe(Effect.timeout('60 seconds')))
