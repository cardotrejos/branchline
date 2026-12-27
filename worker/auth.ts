import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {buttonKeys,ownerSetup} from './installation'
import {strict} from '../shared/model'
import {passkeyRemoval,type PasskeyAccess} from '../shared/connection'
import {base64url, importJWK, jwtVerify} from 'jose'
import {generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse} from '@simplewebauthn/server'
import type {AuthenticationResponseJSON, RegistrationResponseJSON} from '@simplewebauthn/server'
import {check, digest, json, Problem, random, rpc, SqlStore} from './common'
import {AdmissionDenied,admitAnonymous,requesterKey,type AdmissionRows,type SignInMethod} from './auth-admission'
import {activeSession,endOtherSessions,endSession,listAccess,markVerified,recentlyVerified,removePasskey} from './owner-access'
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
    // A separate table keeps the original row shape readable by an older release.
    this.rows('CREATE TABLE IF NOT EXISTS passkey_use(id TEXT PRIMARY KEY,at INTEGER NOT NULL)')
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
  private readonly query:AdmissionRows=(statement,...values)=>this.rows(statement,...values)
  protected activeSession(hash:string){
    return activeSession(this.query,hash,Date.now())
  }
  protected readonly sessionCookie=Effect.fn('auth.sessionCookie')({self:this},function*(this:Access){
    const raw=random()
    const hash=yield* digest(raw)
    this.rows('INSERT INTO tokens VALUES(?,?,?)',hash,'session',Date.now()+week*1000)
    markVerified(this.query,hash,Date.now())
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
        this.query,method,requester,challenge,kind,Date.now())),
      catch:error=>error instanceof AdmissionDenied?new Problem(429,error.message):
        error instanceof Error?error:Error('Could not remember the sign-in request.')
    })
  })
  // A way back in that does not depend on a passkey. The GitHub layer knows
  // whether the owner has completed that sign-in at this address.
  protected alternateSignIn(_origin:string):{github:boolean;proven:boolean}{return {github:false,proven:false}}
  protected passkeyAccess(session:string,origin:string):PasskeyAccess{
    const {github,proven}=this.alternateSignIn(origin)
    return {...listAccess(this.query,session,proven,Date.now()),github,...this.buttonStatus()}
  }
  private redeemSetup(code:string){
    const keys=buttonKeys(this.env)
    check(keys?.id&&keys.matches,403,'Check your two Cloudflare secrets.')
    check(keys.matches(code),401,'The owner code is incorrect or already used.')
    // A single durable statement consumes the code even with concurrent tabs.
    // Enrollment rows outlive sessions and never enter workspace exports.
    const used=this.rows("INSERT OR IGNORE INTO tokens VALUES(?, 'enrolled', ?) RETURNING id",
      'setup:'+keys.id,Number.MAX_SAFE_INTEGER)
    check(used.length===1,401,'The owner code is incorrect or already used.')
  }
  private readonly redeemCode=Effect.fn('auth.redeemCode')({self:this},function*(this:Access,code:unknown){
    check(typeof code==='string' && code.length===24,401,'Enter a fresh sign-in code.')
    this.consume(yield* digest(code),'code')
  })
  private readonly assertPasskey=Effect.fn('auth.assertPasskey')({self:this},function*(this:Access,url:URL,body:Record<string,unknown>,kind:string){
    this.consume(String(body.challenge),kind)
    const response=body.response as AuthenticationResponseJSON
    check(response && typeof response.id==='string',401,'Missing passkey.')
    const row=this.rows<{material:string;uses:number}>('SELECT material,uses FROM passkeys WHERE id=?',response.id)[0]
    check(row,401,'Passkey not recognized.')
    const result=yield* rpc(()=>verifyAuthenticationResponse({
      expectedRPID:url.hostname,expectedOrigin:url.origin,expectedChallenge:String(body.challenge),response,requireUserVerification:true,
      credential:{id:response.id,publicKey:new Uint8Array(base64url.decode(row.material)),counter:row.uses},
    })).pipe(Effect.orElseSucceed(()=>null))
    check(result?.verified,401,'Could not verify this passkey.')
    // A passkey removed while its signature was being checked matches no row.
    const updated=this.rows('UPDATE passkeys SET uses=? WHERE id=? AND uses=? RETURNING id',result.authenticationInfo.newCounter,response.id,row.uses)
    check(updated.length,401,'Please sign in again.')
    this.rows('INSERT OR REPLACE INTO passkey_use VALUES(?,?)',response.id,Date.now())
  })
  protected readonly authorize=Effect.fn('auth.authorize')({self:this},function*(this:Access,path:string,url:URL,session:string|null,body:Record<string,unknown>,request:Request){
    const rpID=url.hostname
    if(path==='/api/auth/setup'){
      const {code}=yield* S.decodeUnknownEffect(ownerSetup,strict)(body)
      this.redeemSetup(code)
      return yield* this.signIn()
    }
    if(path==='/api/auth/login'){
      yield* this.redeemCode(body.code)
      return yield* this.signIn()
    }
    if(path==='/api/auth/logout'){
      if(session) endSession(this.query,session)
      return json({ok:true},200,{'set-cookie':cookie('',0)})
    }
    if(path==='/api/auth/start'){
      const options=yield* rpc(()=>generateAuthenticationOptions({rpID,userVerification:'required'}))
      yield* this.rememberAnonymous(request,'passkey',options.challenge,'authentication')
      return json(options)
    }
    if(path==='/api/auth/finish'){
      yield* this.assertPasskey(url,body,'authentication')
      return yield* this.signIn()
    }
    // Reading the request body can yield, so another tab may have ended this
    // session since its cookie was checked.
    check(session&&this.activeSession(session),401,'Sign in before managing passkeys.')
    if(path==='/api/auth/revoke'){
      // This only ever reduces access, so it needs no repeated owner check.
      return json({ended:endOtherSessions(this.query,session,Date.now())})
    }
    if(path==='/api/auth/verify/start'){
      const allowCredentials=this.rows<{id:string}>('SELECT id FROM passkeys')
      check(allowCredentials.length,409,'No passkey is registered. Verify another way.')
      const options=yield* rpc(()=>generateAuthenticationOptions({rpID,userVerification:'required',allowCredentials}))
      this.remember(options.challenge,'verify:'+session)
      return json(options)
    }
    if(path==='/api/auth/verify'){
      if('code' in body){
        if(this.env.BRANCHLINE_INSTALL==='button-v1')
          this.redeemSetup((yield* S.decodeUnknownEffect(ownerSetup,strict)(body)).code)
        else yield* this.redeemCode(body.code)
      }else yield* this.assertPasskey(url,body,'verify:'+session)
      check(this.activeSession(session),401,'Please sign in again.')
      markVerified(this.query,session,Date.now())
      return json({ok:true})
    }
    if(path==='/api/auth/remove'){
      const {id}=yield* S.decodeUnknownEffect(passkeyRemoval,strict)(body)
      check(recentlyVerified(this.query,session,Date.now()),403,'Verify it’s you before removing a passkey.')
      const result=removePasskey(this.query,id,this.alternateSignIn(url.origin).proven)
      check(result!=='missing',404,'This passkey was already removed.')
      check(result!=='last',409,'Add another passkey before removing your last one.')
      this.revision=crypto.randomUUID()
      return json({ok:true})
    }
    if(path==='/api/auth/register'){
      check(recentlyVerified(this.query,session,Date.now()),403,'Verify it’s you before adding a passkey.')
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
      // Signing out this session elsewhere must also stop a pending passkey.
      check(this.activeSession(session),401,'Please sign in again.')
      const credential=result.registrationInfo.credential
      this.rows('INSERT INTO passkeys VALUES(?,?,?,?)',credential.id,base64url.encode(credential.publicKey),credential.counter,Date.now())
      this.revision=crypto.randomUUID()
      return json({ok:true})
    }
    return yield* Effect.fail(new Problem(404,'Unknown sign-in action.'))
  })
}
