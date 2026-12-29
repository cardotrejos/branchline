import {createHash,generateKeyPairSync,randomUUID,createPrivateKey,createPublicKey} from 'node:crypto'
import {readFile,mkdir,writeFile} from 'node:fs/promises'
import {SignJWT,base64url} from 'jose'
import * as Effect from 'effect/Effect'
import {attempt,io,missing,required,stateDir} from './runtime.ts'

// An e2e worker can reuse its module cache across disposable servers.
// Bind each test identity explicitly instead of reusing the CLI's directory.
export function ownerAt(directory:string){
  const privatePath=directory+'/owner.pem'
  const key=Effect.fn('owner.key')(function*(){
    yield* io(()=>mkdir(directory,{recursive:true,mode:0o700}))
    const existing=yield* io(()=>readFile(privatePath)).pipe(
      Effect.catchIf(missing,()=>Effect.succeed(undefined)))
    if(existing)return yield* attempt(()=>createPrivateKey(existing))
    const pair=yield* attempt(()=>generateKeyPairSync('ec',{namedCurve:'P-256'}))
    yield* io(()=>writeFile(privatePath,pair.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600,flag:'wx'}))
    return pair.privateKey
  })
  const publicValue=Effect.fn('owner.publicValue')(function*(){
    const privateKey=yield* key()
    return base64url.encode(JSON.stringify(createPublicKey(privateKey).export({format:'jwk'})))
  })
  const proof=Effect.fn('owner.proof')(function*(origin:string,path:string,body:string,method='POST'){
    const privateKey=yield* key()
    const digest=createHash('sha256').update(body).digest('base64url')
    return yield* io(()=>new SignJWT({route:method+' '+path,digest}).setProtectedHeader({alg:'ES256'})
      .setIssuer('branchline-owner').setAudience(origin).setIssuedAt().setExpirationTime('60s').setJti(randomUUID()).sign(privateKey))
  })

  function admin<T=Record<string,unknown>>(origin:string,path:string,payload:unknown={}){
    return Effect.gen(function*(){
      const body=yield* attempt(()=>JSON.stringify(payload))
      const signature=yield* proof(origin,path,body)
      const res=yield* io(signal=>fetch(origin+path,{method:'POST',body,redirect:'error',signal,
        headers:{Authorization:'Bearer '+signature,'Content-Type':'application/json','X-Branchline':'1'}}))
      if(!res.ok){
        const data=yield* io(()=>res.json() as Promise<{error?:string}>).pipe(Effect.orElseSucceed(()=>null))
        return yield* Effect.fail(Error('Branchline returned '+res.status+' for '+path+'. '+(data?.error??'Check the Worker logs.')))
      }
      return yield* io(()=>res.json() as Promise<T>)
    }).pipe(Effect.timeout('60 seconds'),Effect.withSpan('owner.admin'))
  }
  return {privatePath,publicValue,proof,admin}
}
export const {privatePath,publicValue,proof,admin}=ownerAt(stateDir)
export const localURL='http://127.0.0.1:'+(process.env.PORT||'8741')
export const endpoint=Effect.fn('owner.endpoint')(function*(){
  if(process.argv.includes('--local'))return localURL
  const value=process.env.BRANCHLINE_ORIGIN||(yield* io(()=>readFile(stateDir+'/origin','utf8')).pipe(
    Effect.catchIf(missing,()=>Effect.succeed('')))).trim()
  yield* required(value,'No private Worker configured. Deploy or use --local.')
  const url=yield* attempt(()=>new URL(value))
  yield* required(url.protocol==='https:'&&url.origin===value,'A private HTTPS Worker origin is required.')
  return value
})
export const verifyPrivacy=Effect.fn('owner.verifyPrivacy')(function*(origin:string){
  yield* Effect.forEach(['workspace','overview','catalog?page=projects','events','search','ci','status','github','github/sign-in'],path=>Effect.gen(function*(){
    const init:RequestInit=path==='search'||path==='ci'?{method:'POST',headers:{'X-Branchline':'1','Content-Type':'application/json'},body:'{"q":""}'}:{}
    const response=yield* io(signal=>fetch(origin+'/api/'+path,{...init,redirect:'error',signal})).pipe(Effect.timeout('15 seconds'))
    yield* required(response.status===401,'The anonymous read check failed for '+path+'. No metadata sent.')
    const error=yield* io(()=>response.json() as Promise<{error?:string}>)
    yield* required(error.error==='Sign in to open this workspace.','Unexpected private API. No metadata sent.')
  }),{concurrency:3,discard:true})
})
export const destination=Effect.fn('owner.destination')(function*(){
  const origin=yield* endpoint()
  if(origin!==localURL)yield* verifyPrivacy(origin)
  return origin
})
