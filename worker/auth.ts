import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {buttonKeys,ownerSetup} from './installation'
import {strict} from '../shared/model'
import {base64url, importJWK, jwtVerify} from 'jose'
import {generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse} from '@simplewebauthn/server'
import type {AuthenticationResponseJSON, RegistrationResponseJSON} from '@simplewebauthn/server'
import {check, digest, json, Problem, random, rpc, SqlStore} from './common'
import {AdmissionDenied,admitAnonymous,requesterKey,type SignInMethod} from './auth-admission'
import type {Env} from './common'

const sessionName='__Host-branchline'
const week=7*24*60*60
const cookie=(key:string,seconds:number)=>sessionName+'='+key+'; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age='+seconds

export class Access extends SqlStore {
  constructor(ctx: DurableObjectState,env:Env) {
    super(ctx,env)
    this.rows('CREATE TABLE IF NOT EXISTS workspace(name TEXT PRIMARY KEY,value TEXT NOT NULL)')
    this.rows('CREATE TABLE IF NOT EXISTS tokens(id TEXT PRIMARY KEY,kind TEXT NOT NULL,expires INTEGER NOT NULL)')
    this.rows('CREATE INDEX IF NOT EXISTS expiry ON tokens(expires)')
    this.rows('CREATE TABLE IF NOT EXISTS passkeys(id TEXT PRIMARY KEY,material TEXT NOT NULL,uses INTEGER NOT NULL,created INTEGER NOT NULL)')
  }
  protected buttonStatus(){
    if(this.env.BRANCHLINE_INSTALL!=='button-v1')return {}
    const keys=buttonKeys(this.env)
    if(!keys?.id)return {setup:'missing' as const}
    const used=this.rows("SELECT 1 FROM tokens WHERE id=? AND kind='enrolled'",'setup:'+keys.id)
    return {setup:used.length?'used' as const:'ready' as const}
  }
  protected readonly admin=Effect.fn('auth.admin')({self:this},function*(this:Access,request:Request,url:URL,body:string){
    const authorization=request.headers.get('Authorization')
    const owner=this.env.OWNER_KEY
    check(owner&&authorization&&authorization.startsWith('Bearer '),401,'Owner signature required.')
    const key=yield* rpc(()=>importJWK(JSON.parse(new TextDecoder().decode(base64url.decode(owner))),'ES256'))
    const {payload}=yield* rpc(()=>jwtVerify(authorization.slice(7),key,{
      algorithms:['ES256'],issuer:'branchline-owner',audience:url.origin,maxTokenAge:'90s',
      requiredClaims:['exp','iat','jti']
    }))
    const correct=payload.route===request.method+' '+url.pathname+url.search&&payload.digest===(yield* digest(body))
    check(correct&&payload.jti&&payload.exp&&payload.exp*1000<=Date.now()+120000,401,'Invalid proof.')
    this.rows('DELETE FROM tokens WHERE expires<=?',Date.now())
    this.rows('INSERT INTO tokens VALUES(?,?,?)','jwt:'+payload.jti,'jwt',payload.exp*1000)
  },Effect.catchCause(()=>Effect.fail(new Problem(401,'Owner signature is missing, expired or already used.'))))
  protected readonly issueCode=Effect.fn('auth.issueCode')({self:this},function*(this:Access){
    const code=random().slice(0,24)
    this.rows('INSERT INTO tokens VALUES(?,?,?)',yield* digest(code),'code',Date.now()+120_000)
    return json({code})
  })
  protected readonly fromCookie=Effect.fn('auth.fromCookie')({self:this},function*(this:Access,request:Request){
    const key=request.headers.get('Cookie')?.split(/;\s*/).find(k=>k.startsWith(sessionName+'='))?.slice(sessionName.length+1)
    if (!key || key.length>80) return null
    const hash=yield* digest(key)
    return this.activeSession(hash)?hash:null
  })
  protected activeSession(hash:string){
    return this.rows('SELECT 1 AS found FROM tokens WHERE id=? AND kind=? AND expires>?',hash,'session',Date.now()).length!==0
  }
  protected readonly sessionCookie=Effect.fn('auth.sessionCookie')({self:this},function*(this:Access){
    const raw=random()
    this.rows('INSERT INTO tokens VALUES(?,?,?)',yield* digest(raw),'session',Date.now()+week*1000)
    return cookie(raw,week)
  })
  private readonly signIn=Effect.fn('auth.signIn')({self:this},function*(this:Access){
    return json({ok:true},200,{'set-cookie':yield* this.sessionCookie()})
  })
  private consume(challenge:string,kind:string) {
    const used=this.rows('DELETE FROM tokens WHERE id=? AND kind=? AND expires>? RETURNING id',challenge,kind,Date.now())
    check(used.length===1,401,'This sign-in has expired or was already used.')
  }
  private remember(challenge:string,kind:string) {
    this.rows('DELETE FROM tokens WHERE expires<=?',Date.now())
    const active=this.rows<{n:number}>('SELECT COUNT(*) as n FROM tokens WHERE kind=?',kind)[0].n
    check(active<100,429,'Please wait before trying again.')
    this.rows('INSERT INTO tokens VALUES(?,?,?)',challenge,kind,Date.now()+120_000)
  }
  protected readonly rememberAnonymous=Effect.fn('auth.rememberAnonymous')({self:this},function*(this:Access,
    request:Request,method:SignInMethod,challenge:string,kind:string){
    const requester=yield* requesterKey(request)
    yield* Effect.try({
      try:()=>this.ctx.storage.transactionSync(()=>admitAnonymous(
        (statement,...values)=>this.rows(statement,...values),method,requester,challenge,kind,Date.now())),
      catch:error=>error instanceof AdmissionDenied?new Problem(429,error.message):
        error instanceof Error?error:Error('Could not remember the sign-in request.')
    })
  })
  protected readonly authorize=Effect.fn('auth.authorize')({self:this},function*(this:Access,path:string,url:URL,session:string|null,body:Record<string,unknown>,request:Request){
    const rpID=url.hostname
    if(path==='/api/auth/setup'){
      const keys=buttonKeys(this.env)
      check(keys?.id&&keys.matches,403,'Check your two Cloudflare secrets.')
      const {code}=yield* S.decodeUnknownEffect(ownerSetup,strict)(body)
      check(keys.matches(code),401,'The owner code is incorrect or already used.')
      // A single durable statement consumes the code even with concurrent tabs.
      // Enrollment rows outlive sessions and never enter workspace exports.
      const used=this.rows("INSERT OR IGNORE INTO tokens VALUES(?, 'enrolled', ?) RETURNING id",
        'setup:'+keys.id,Number.MAX_SAFE_INTEGER)
      check(used.length===1,401,'The owner code is incorrect or already used.')
      return yield* this.signIn()
    }
    if(path==='/api/auth/login'){
      check(typeof body.code==='string' && body.code.length===24,401,'Enter a fresh sign-in code.')
      this.consume(yield* digest(body.code),'code')
      return yield* this.signIn()
    }
    if(path==='/api/auth/logout'){
      if(session) this.rows('DELETE FROM tokens WHERE id=? AND kind=?',session,'session')
      return json({ok:true},200,{'set-cookie':cookie('',0)})
    }
    if(path==='/api/auth/start'){
      const options=yield* rpc(()=>generateAuthenticationOptions({rpID,userVerification:'required'}))
      yield* this.rememberAnonymous(request,'passkey',options.challenge,'authentication')
      return json(options)
    }
    if(path==='/api/auth/finish'){
      this.consume(String(body.challenge),'authentication')
      const response=body.response as AuthenticationResponseJSON
      check(response && typeof response.id==='string',401,'Missing passkey.')
      const row=this.rows<{material:string;uses:number}>('SELECT material,uses FROM passkeys WHERE id=?',response.id)[0]
      check(row,401,'Passkey not recognized.')
      const result=yield* rpc(()=>verifyAuthenticationResponse({
        expectedRPID:rpID,expectedOrigin:url.origin,expectedChallenge:String(body.challenge),response,requireUserVerification:true,
        credential:{id:response.id,publicKey:new Uint8Array(base64url.decode(row.material)),counter:row.uses},
      })).pipe(Effect.orElseSucceed(()=>null))
      check(result?.verified,401,'Could not verify this passkey.')
      const updated=this.rows('UPDATE passkeys SET uses=? WHERE id=? AND uses=? RETURNING id',result.authenticationInfo.newCounter,response.id,row.uses)
      check(updated.length,401,'Please sign in again.')
      return yield* this.signIn()
    }
    check(session,401,'Sign in before managing passkeys.')
    if(path==='/api/auth/register'){
      const options=yield* rpc(()=>generateRegistrationOptions({
        rpName:'Branchline',rpID,userName:'Studio owner',userID:new TextEncoder().encode('studio-owner'),
        attestationType:'none',authenticatorSelection:{residentKey:'required',userVerification:'required'},
        excludeCredentials:this.rows<{id:string}>('SELECT id FROM passkeys')
      }))
      this.remember(options.challenge,'register:'+session)
      return json(options)
    }
    if(path==='/api/auth/confirm'){
      this.consume(String(body.challenge),'register:'+session)
      const result=yield* rpc(()=>verifyRegistrationResponse({
        response:body.response as RegistrationResponseJSON,expectedOrigin:url.origin,expectedRPID:rpID,
        expectedChallenge:String(body.challenge),requireUserVerification:true
      })).pipe(Effect.orElseSucceed(()=>null))
      check(result?.verified && result.registrationInfo,400,'Could not add the passkey.')
      const credential=result.registrationInfo.credential
      this.rows('INSERT INTO passkeys VALUES(?,?,?,?)',credential.id,base64url.encode(credential.publicKey),credential.counter,Date.now())
      return json({ok:true})
    }
    return yield* Effect.fail(new Problem(404,'Unknown sign-in action.'))
  })
}
