import * as Effect from 'effect/Effect'
import {spawn} from 'node:child_process'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {strict as assert} from 'node:assert'
import {createServer} from 'node:net'
import {step} from './runtime.ts'

export const testDigest='9'.repeat(64)
const freePort=Effect.gen(function*(){
  const listener=createServer().listen(0,'127.0.0.1')
  yield* step(signal=>once(listener,'listening',{signal}))
  const address=listener.address()
  yield* Effect.callback<void,Error>(resume=>{
    listener.close(error=>resume(error?Effect.fail(error):Effect.void))
  })
  if(!address||typeof address==='string')return yield* Effect.fail(Error('No available port.'))
  return address.port
})

// Both suites run the exact packaged modules in fully disposable workerd state.
export const localServer=Effect.fn('test.localServer')(function*(identityDirectory?:string,stateDirectory?:string,github?:{origin:string;vault:string;personal?:'button'|'cli';code?:string}){
  const directory=yield* Effect.acquireRelease(
    step(()=>mkdtemp(join(tmpdir(),'branchline-integration-'))),
    dir=>step(()=>rm(dir,{force:true,recursive:true,maxRetries:3})).pipe(Effect.orDie))
  const identity=identityDirectory??directory
  process.env.BRANCHLINE_HOME=join(identity,'profile')
  const {ownerAt,verifyPrivacy}=yield* step(()=>import('../scripts/owner.ts'))
  const {admin,publicValue,privatePath}=ownerAt(join(identity,'profile'))
  assert.ok(privatePath.startsWith(identity+'/'))
  const port=yield* freePort
  const origin='http://127.0.0.1:'+port
  const publicKey=yield* publicValue()
  const child=yield* Effect.acquireRelease(
    Effect.sync(()=>spawn('../node_modules/.bin/cf',['dev','--mode',github?.personal?'personal':'preview','--','--ip','127.0.0.1','--port',String(port),
      '--inspector-port','0','--persist-to',stateDirectory??join(directory,'state'),'--var','BRANCHLINE_BUNDLE_SHA256:'+testDigest,
      ...(github?.personal==='button'?['--var','BRANCHLINE_INSTALL:button-v1','--var','BRANCHLINE_OWNER_CODE:'+github.code,'--var','BRANCHLINE_VAULT_SECRET:'+github.vault]:
        ['--var','OWNER_KEY:'+publicKey,...(github?['--var','GITHUB_VAULT_KEY:'+github.vault]:[])]),
      ...(github?.personal==='cli'?['--var','BRANCHLINE_INSTALL:cli-v1']:[]),
      ...(github?['--var','GITHUB_TEST_ORIGIN:'+github.origin]:[])],{
      cwd:'cloudflare',env:{...process.env,WRANGLER_HIDE_BANNER:'true',WRANGLER_SEND_METRICS:'false',NO_COLOR:'1'},stdio:['ignore','pipe','pipe']
    })),task=>Effect.gen(function*(){
      if(task.exitCode!==null||task.signalCode!==null)return
      yield* step(signal=>{
        const closed=once(task,'exit',{signal})
        task.kill('SIGTERM')
        return closed
      }).pipe(Effect.timeout(3500),Effect.ignore)
      if(task.exitCode===null&&task.signalCode===null)task.kill('SIGKILL')
    }))
  let tail=''
  const collect=(s:Buffer)=>{tail=(tail+s.toString()).slice(-1200)}
  child.stdout.on('data',collect);child.stderr.on('data',collect)
  let cookie=''
  function request(path:string,payload?:unknown,authenticated=true){
    return step(signal=>fetch(origin+'/api/'+path,{
      method:payload===undefined?'GET':'POST',body:payload===undefined?undefined:JSON.stringify(payload),redirect:'error',signal,
      headers:{'X-Branchline':'1','Content-Type':'application/json',Origin:origin,...(authenticated?{Cookie:cookie}:{})}
    }))
  }
  function post<T>(path:string,payload:unknown){
    return Effect.gen(function*(){
      const result=yield* request(path,payload)
      if(!result.ok)return yield* Effect.fail(Error(path+' returned '+result.status+' '+(yield* step(()=>result.text())).slice(0,190)))
      return yield* step(()=>result.json() as Promise<T>)
    })
  }
  const login=Effect.fn('test.login')(function*(){
    const ticket=yield* admin<{code:string}>(origin,'/admin/ticket')
    const login=yield* request('auth/login',ticket,false)
    assert.equal(login.status,200)
    const data=login.headers.get('set-cookie')??''
    assert.ok(data.includes('HttpOnly')&&data.includes('Secure')&&data.includes('SameSite=Strict'))
    cookie=data.split(';')[0]
    assert.equal((yield* request('auth/login',ticket,false)).status,401)
    return cookie
  })
  for(let n=0;n<150;n++){
    if(child.exitCode!==null)return yield* Effect.fail(Error('cf dev failed. '+tail.replace(/(?:GITHUB_VAULT_KEY|OWNER_KEY|BRANCHLINE_OWNER_CODE|BRANCHLINE_VAULT_SECRET)[^\n]*/g,'[redacted]')))
    const ready=yield* step(signal=>fetch(origin+'/health',{signal})).pipe(
      Effect.map(r=>r.ok),Effect.orElseSucceed(()=>false))
    if(ready){
      yield* verifyPrivacy(origin)
      return {origin,directory,request,post,login,admin,slug:'fixture-'+randomUUID().slice(0,8)}
    }
    yield* Effect.sleep(200)
  }
  return yield* Effect.fail(Error('Worker did not become ready.'))
})
