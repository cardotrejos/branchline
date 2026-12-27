import * as Effect from 'effect/Effect'
import * as Cause from 'effect/Cause'
import * as S from 'effect/Schema'
import type {GithubAccess,GithubConnection} from '../shared/connection'
import {buttonKeys} from './installation'
import {emptySnapshot,project} from '../shared/model'
import {Workspace} from './workspace'
import {ciManifest,convertCI} from './project-source'
import {githubProjectId} from '../shared/project-ci'
import {engine} from './refresh'
import {check,digest,json,Problem,random,rpc,type Env} from './common'
import {convertManifest,deliveryIndex,findInstallation,GithubFailure,installationToken,manifestFor,verifyWebhook,
  type InstallationToken,type Registration} from './github-api'
import {listMembers,mergeProjects,openWork,readRuns,readRunChanges,historySince,type Member} from './github-source'
import {authorization,binding,convertLogin,destination,finishLogin,loginHeaders,loginManifest,verifierFrom,verifyOwner,
  type LoginApp} from './github-login'
import {decodeFocus,mergeFocus,type Invalidation} from './github-focus'

const sameProjects=S.toEquivalence(S.Array(project))
const cookieName='__Host-branchline-github'
const setupCookie=(value:string)=>cookieName+'='+value+'; Secure; HttpOnly; Path=/; SameSite=Lax; Max-Age='+(value?600:0)
const setupValue=(req:Request)=>req.headers.get('Cookie')?.split(/;\s*/).find(c=>c.startsWith(cookieName+'='))?.slice(cookieName.length+1)
const redirect=(location:string,back='')=>new Response(null,{status:303,headers:{location,'Cache-Control':'no-store',
  'Referrer-Policy':'no-referrer','Set-Cookie':setupCookie(back)}})
const ownerName=S.String.check(S.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/))
export const setupRequest=S.Struct({owner:S.optional(ownerName)})
const sweepPeriod=6*60*60*1000
const sweep=8, full=16, membership=4, workflows=2, metadata=1
const stamp=(n:number|null)=>n?new Date(n).toISOString():null
type State={
  phase:'registered'|'connected'|'suspended'|'removed'
  installed:number|null;selection:'all'|'selected'|null
  requested:number|null;total:number;scanning:boolean;lastSweep:number|null;nextSweep:number;cooldown:number
  delivered:number;duplicates:number;lastDelivery:number|null;lastEvent:string|null
  lastApplied?:{event:string;at:string;ms:number}
  checked?:number;nextCheck?:number;rechecks?:number;checkError?:string|null
}
type Task={repo:number;version:number;mask:number;attempts:number;priority:number;due:number}
const initial=():State=>({phase:'registered',installed:null,selection:null,requested:null,total:0,scanning:false,
  lastSweep:null,nextSweep:Date.now()+60_000,cooldown:0,delivered:0,duplicates:0,lastDelivery:null,lastEvent:null})

// A Studio has one durable mailbox. All SQL transitions are synchronous. A
// provider read may yield, so only the same task version may publish or retire.
// The installation access token is deliberately absent from durable storage.
export class GithubStudio extends Workspace{
  private access?:InstallationToken
  constructor(ctx:DurableObjectState,env:Env){
    super(ctx,env)
    this.rows('CREATE TABLE IF NOT EXISTS github_app(singleton INTEGER PRIMARY KEY CHECK(singleton=1), registration TEXT NOT NULL,state TEXT NOT NULL)')
    this.rows('CREATE TABLE IF NOT EXISTS github_login(singleton INTEGER PRIMARY KEY CHECK(singleton=1),registration TEXT NOT NULL,used INTEGER)')
    this.rows('CREATE TABLE IF NOT EXISTS github_delivery(id TEXT PRIMARY KEY,at INTEGER NOT NULL)')
    this.rows('CREATE INDEX IF NOT EXISTS github_expiry ON github_delivery(at)')
    this.rows('CREATE TABLE IF NOT EXISTS github_member(repo INTEGER PRIMARY KEY,node TEXT NOT NULL UNIQUE,covered INTEGER NOT NULL)')
    this.rows('CREATE TABLE IF NOT EXISTS github_work(repo INTEGER PRIMARY KEY,version INTEGER NOT NULL,mask INTEGER NOT NULL,priority INTEGER NOT NULL,due INTEGER,attempts INTEGER NOT NULL,error TEXT)')
    this.rows('CREATE INDEX IF NOT EXISTS github_due ON github_work(due,priority)')
    this.rows('CREATE TABLE IF NOT EXISTS github_focus(repo INTEGER PRIMARY KEY REFERENCES github_work(repo) ON DELETE CASCADE,plan TEXT NOT NULL)')
  }
  protected get cloud(){return !!(this.env.GITHUB_VAULT_KEY||buttonKeys(this.env))}
  protected ciApp(){
    const app=this.get<Registration|null>('ciApp',null)
    return app&&this.cloud&&this.registration()?.account===app.account?app:null
  }
  protected registration():Registration|null{
    const row=this.rows<{registration:string}>('SELECT registration FROM github_app')[0]
    return row?JSON.parse(row.registration):null
  }
  private loginApp(origin:string){
    const row=this.rows<{registration:string;used:number|null}>('SELECT registration,used FROM github_login')[0]
    if(!row||!this.cloud)return null
    const login=JSON.parse(row.registration) as LoginApp
    return login.origin===origin&&login.account===this.registration()?.account?{login,used:row.used}:null
  }
  protected loginAccess(origin:string):GithubAccess{
    const app=this.loginApp(origin)
    return {available:this.cloud&&!!this.registration(),slug:app?.login.slug??null,lastUsed:stamp(app?.used??null)}
  }
  private state():State|null{
    const row=this.rows<{state:string}>('SELECT state FROM github_app')[0]
    return row?JSON.parse(row.state):null
  }
  private save(state:State){
    this.rows('UPDATE github_app SET state=?',JSON.stringify(state))
    this.revision=crypto.randomUUID()
  }
  private pending(){
    return this.rows<{pending:number;parked:number;due:number|null}>(
      'SELECT COUNT(due) AS pending,COUNT(*)-COUNT(due) AS parked,MIN(due) AS due FROM github_work')[0]
  }
  protected connection(timing=false):GithubConnection{
    const state=this.state()
    const app=this.registration()
    const failure=this.rows<{error:string;due:number|null}>(
      'SELECT error,due FROM github_work WHERE error IS NOT NULL ORDER BY due IS NULL DESC,due LIMIT 1')[0]
    const {pending,parked}=this.pending()
    return {phase:state?.phase??(this.cloud?'setup':'unavailable'),slug:app?.slug??null,
      owner:app?.owner??this.snapshot()?.owner??null,installed:state?.installed??null,selection:state?.selection??null,
      pending,parked,delivered:state?.delivered??0,duplicates:state?.duplicates??0,lastEvent:state?.lastEvent??null,
      lastDelivery:stamp(state?.lastDelivery??null),lastSweep:stamp(state?.lastSweep??null),nextSweep:stamp(state?.nextSweep??null),
      error:failure?.error??null,retryAt:stamp(failure?.due??null),
      ...(timing&&state?.phase==='connected'?{recovery:{checked:stamp(state.checked??null),
        next:stamp(state.nextCheck??null),rechecks:state.rechecks??0,error:state.checkError??null}}:{}),
      ...(timing&&state?.lastApplied?{lastApplied:state.lastApplied}:{})}
  }
  protected override syncStatus(){
    if(!this.cloud)return super.syncStatus()
    const state=this.state()
    return {connected:state?.phase==='connected',requested:stamp(state?.requested??null),
      error:!!this.rows('SELECT 1 FROM github_work WHERE due IS NULL LIMIT 1').length}
  }
  protected override syncReport(){
    if(!this.cloud)return super.syncReport()
    const state=this.state()
    const status=this.syncStatus()
    if(!state?.requested||!state.total)return status
    const left=this.rows<{n:number}>('SELECT COUNT(*) AS n FROM github_work WHERE repo<>0')[0].n
    return {...status,progress:{step:'histories' as const,done:Math.max(0,state.total-left),total:state.total}}
  }
  protected readonly registerApp=Effect.fn('github.registration')({self:this},function*(this:GithubStudio,
    session:string|null,origin:string,provided?:string,identity=false,projectId?:string){
    check(this.cloud&&session&&this.activeSession(session),403,'Use a signed-in deployed workspace.')
    const previous=this.registration()
    if(projectId){
      check(previous&&!this.ciApp()&&S.is(githubProjectId)(projectId),409,'Check the CI App connection.')
    }else if(identity){
      check(previous,409,'Register the workspace owner first.')
      check(!this.rows('SELECT 1 FROM github_login').length,409,'GitHub sign-in is already configured.')
    }else check(!previous,409,'A GitHub App is already registered.')
    const expected=this.snapshot()?.owner??previous?.owner??provided
    check(expected&&(!provided||provided===expected)&&S.is(ownerName)(expected),400,'Choose the workspace owner.')
    const state=random(),nonce=random()
    const hash=yield* digest([state,nonce,origin,projectId?'ci':identity?'identity':'sync'].join('/'))
    // The owner's main session stays SameSite=Strict. A second short-lived
    // cookie binds the redirect to this browser and the initiating session.
    this.ctx.storage.transactionSync(()=>{
      this.rows("DELETE FROM tokens WHERE kind LIKE 'github:%'")
      this.rows('INSERT INTO tokens VALUES(?,?,?)',hash,'github:'+session+':'+expected+(projectId?':'+projectId:''),Date.now()+600_000)
    })
    const manifest=projectId?ciManifest(origin,expected):identity?loginManifest(origin,expected):manifestFor(origin,expected)
    return json({state,manifest:JSON.stringify(manifest)},200,{'Set-Cookie':setupCookie(nonce)})
  })
  protected readonly onGithub=Effect.fn('github.callback')({self:this},function*(this:GithubStudio,req:Request,url:URL){
    if(url.pathname==='/github/installed'&&req.method==='GET')return redirect('/settings')
    if(url.pathname==='/github/webhook'&&req.method==='POST')return yield* this.webhook(req)
    if(url.pathname==='/github/sign-in/callback'&&req.method==='GET')return yield* this.completeLogin(req,url)
    if(url.pathname==='/github/ci/installed'&&req.method==='GET'){
      // GitHub can omit state on an installation redirect. Only this browser
      // should learn the return project. Neither value authorizes a build.
      const id=url.searchParams.get('state')??setupValue(req)??''
      return redirect(S.is(githubProjectId)(id)?'/project?project='+id+'&tab=runs&setup=ci':'/projects')
    }
    const ci=url.pathname==='/github/ci/callback'
    const identity=url.pathname==='/github/sign-in/registered'
    check((ci||identity||url.pathname==='/github/callback')&&req.method==='GET',404,'Unknown GitHub endpoint.')
    const code=url.searchParams.get('code')??''
    const state=url.searchParams.get('state')??''
    const nonce=setupValue(req)
    check(this.cloud&&nonce&&state.length===43&&/^[\w-]{10,256}$/.test(code),403,'Invalid App registration request.')
    const hash=yield* digest([state,nonce,url.origin,ci?'ci':identity?'identity':'sync'].join('/'))
    const row=this.rows<{kind:string}>("DELETE FROM tokens WHERE id=? AND expires>? AND kind LIKE 'github:%' RETURNING kind",
      hash,Date.now())[0]
    const [,session,owner,projectId]=row?.kind.split(':')??[]
    check(session&&owner&&this.activeSession(session),403,'Start App registration again in Settings.')
    if(ci){
      const source=this.registration()
      check(source&&source.owner===owner&&!this.ciApp()&&S.is(githubProjectId)(projectId),
        409,'Restart CI setup from this project.')
      const app=yield* convertCI(this.env,code,source).pipe(
        Effect.catchIf(e=>e instanceof GithubFailure,()=>Effect.fail(new Problem(502,'GitHub could not register CI.'))))
      check(!this.ciApp()&&this.activeSession(session)&&this.registration()?.account===app.account,
        409,'The owner or CI registration changed.')
      this.set('ciApp',app)
      return redirect('https://github.com/apps/'+app.slug+'/installations/new?state='+projectId,projectId)
    }
    if(identity){
      const source=this.registration()
      check(source&&source.owner===owner&&!this.loginApp(url.origin),409,'Check GitHub sign-in in Settings.')
      const login=yield* convertLogin(this.env,url.origin,code,source).pipe(
        Effect.catchIf(e=>e instanceof GithubFailure,()=>Effect.fail(new Problem(502,'GitHub could not register sign-in.'))))
      check(this.activeSession(session)&&this.registration()?.account===login.account&&!this.loginApp(url.origin),
        409,'The owner or registration changed.')
      this.rows('INSERT INTO github_login VALUES(1,?,NULL)',JSON.stringify(login))
      this.revision=crypto.randomUUID()
      return redirect('/settings#workspace-access')
    }
    check(!this.registration(),409,'A GitHub App is already registered.')
    const app=yield* convertManifest(this.env,code,owner).pipe(Effect.catchIf(e=>e instanceof GithubFailure,
      ()=>Effect.fail(new Problem(502,'GitHub could not complete App registration.'))))
    check(!this.registration()&&this.activeSession(session)&&(!this.snapshot()||this.snapshot()?.owner===owner),
      409,'The owner or registration changed.')
    const next=initial()
    this.rows('INSERT INTO github_app VALUES(1,?,?)',JSON.stringify(app),JSON.stringify(next))
    this.revision=crypto.randomUUID()
    yield* this.wake()
    return redirect('https://github.com/apps/'+app.slug+'/installations/new')
  })

  protected readonly startLogin=Effect.fn('github.startLogin')({self:this},function*(this:GithubStudio,origin:string,next:string){
    const login=this.loginApp(origin)?.login
    check(login,409,'GitHub sign-in is unavailable. Use a passkey or an owner code.')
    const page=destination(origin,next)
    const state=random(),verifier=random()
    const hash=yield* binding(login,state,verifier)
    const authorize=yield* authorization(login,state,verifier)
    this.ctx.storage.transactionSync(()=>{
      this.rows('DELETE FROM tokens WHERE expires<=?',Date.now())
      const {n}=this.rows<{n:number}>("SELECT COUNT(*) AS n FROM tokens WHERE kind GLOB 'login:*'")[0]
      check(n<128,429,'Please wait before starting another sign-in.')
      this.rows('INSERT INTO tokens VALUES(?,?,?)',hash,'login:'+page,Date.now()+600_000)
    })
    return Response.json({authorize},{headers:loginHeaders(state,verifier)})
  })
  private readonly completeLogin=Effect.fn('github.completeLogin')({self:this},function*(this:GithubStudio,req:Request,url:URL){
    const {origin,searchParams}=url
    const login=this.loginApp(origin)?.login
    const state=searchParams.getAll('state').length===1?searchParams.get('state')!:''
    const verifier=verifierFrom(req,state)
    const expired=()=>finishLogin(origin,state,'/',{error:'expired'})
    if(!login||!verifier||!/^[\w-]{43}$/.test(verifier))return expired()
    // Bind provider state to this browser and consume it before any provider
    // I/O. A concurrent callback cannot reuse the authorization.
    const hash=yield* binding(login,state,verifier)
    const pending=this.rows<{kind:string}>("DELETE FROM tokens WHERE id=? AND kind GLOB 'login:*' AND expires>? RETURNING kind",
      hash,Date.now())[0]
    if(!pending)return expired()
    const next=pending.kind.slice(6)
    if(searchParams.has('error'))return finishLogin(origin,state,next,{error:'denied'})
    const code=searchParams.get('code')??''
    if(!/^[\w-]{10,256}$/.test(code)||searchParams.getAll('code').length!==1)return finishLogin(origin,state,next,{error:'expired'})
    const verified=yield* verifyOwner(this.env,login,code,verifier).pipe(Effect.orElseSucceed(()=>null))
    if(verified===null)return finishLogin(origin,state,next,{error:'provider'})
    if(!verified)return finishLogin(origin,state,next,{error:'owner'})
    if(this.loginApp(origin)?.login.client!==login.client)return expired()
    const session=yield* this.sessionCookie()
    this.rows('UPDATE github_login SET used=?',Date.now())
    this.revision=crypto.randomUUID()
    return finishLogin(origin,state,next,{session})
  })

  private enqueue(state:State,repo:number,mask:number,priority:number,due=Date.now(),event?:Invalidation){
    const prior=repo?this.rows<{mask:number;plan:string|null}>(
      'SELECT mask,plan FROM github_work LEFT JOIN github_focus USING(repo) WHERE repo=?',repo)[0]:undefined
    const plan=mergeFocus(prior,!!(mask&workflows),event)
    this.rows('INSERT INTO github_work VALUES(?,1,?,?,?,0,NULL) ON CONFLICT(repo) DO UPDATE SET '+
      'version=version+1,mask=mask|excluded.mask,priority=MIN(priority,excluded.priority),'+
      'due=MIN(COALESCE(due,excluded.due),excluded.due),attempts=0,error=NULL',repo,mask,priority,due)
    if(plan)this.rows('INSERT INTO github_focus VALUES(?,?) ON CONFLICT(repo) DO UPDATE SET plan=excluded.plan',repo,JSON.stringify(plan))
    state.requested??=Date.now()
  }
  protected readonly refreshCloud=Effect.fn('github.refresh')({self:this},function*(this:GithubStudio,force:boolean){
    const state=this.state()
    check(this.cloud&&state,409,'Connect your GitHub App in Settings.')
    const recover=force&&!!this.rows('SELECT 1 FROM github_work WHERE error IS NOT NULL LIMIT 1').length
    if(recover||!state.scanning&&!this.rows('SELECT 1 FROM github_work WHERE repo=0 AND due IS NOT NULL').length){
      this.enqueue(state,0,force?full:sweep,0)
      this.save(state)
    }
    yield* this.wake()
    return json({ok:true},202)
  })
  private readonly webhook=Effect.fn('github.receive')({self:this},function*(this:GithubStudio,req:Request){
    const app=this.registration()
    check(app,401,'Invalid delivery signature.')
    const {delivery,event,repository,installation,run,heads}=yield* verifyWebhook(this.env,app,req)
    const state=this.state()!
    const now=Date.now()
    const account=installation?.account?.id
    const owned=!!installation&&(!installation.app_id||installation.app_id===app.id)&&
      (event==='installation'||event==='installation_repositories'?account===app.account:
        repository?.owner.id===app.account)
    const repo=repository?.id??0
    const known=repo!==0&&!!this.rows('SELECT 1 FROM github_member WHERE repo=?',repo).length
    const mask=engine.githubEvent(event,owned,!!state.installed&&installation?.id===state.installed&&state.phase==='connected',known)
    if(!mask&&event!=='ping')return json({accepted:false},202)
    const fresh=this.ctx.storage.transactionSync(()=>{
      this.rows('DELETE FROM github_delivery WHERE at<?',now-7*86_400_000)
      const inserted=this.rows('INSERT OR IGNORE INTO github_delivery VALUES(?,?) RETURNING id',delivery,now).length
      if(inserted){
        state.delivered++
        state.lastDelivery=now
        state.lastEvent=event
        if(mask===membership)this.enqueue(state,0,mask,0,now+300)
        else if(mask)this.enqueue(state,repo,mask,1,now+400,{event,received:now,run,heads})
      }else state.duplicates++
      this.save(state)
      return !!inserted
    })
    // A redelivery can also repair a lost wake-up. Never acknowledge before
    // both the work and the next alarm have crossed the storage output gate.
    yield* this.wake()
    return json({accepted:true,duplicate:!fresh},202)
  })

  private readonly wake=Effect.fn('github.wake')({self:this},function*(this:GithubStudio){
    const state=this.state()
    if(!state)return
    // A membership barrier also holds back project retries. A parked
    // inventory must wait for the next sweep instead of spinning the alarm.
    const barrier=this.rows<{due:number|null}>('SELECT due FROM github_work WHERE repo=0')[0]
    const due=barrier?barrier.due:this.pending().due
    const audit=state.phase==='connected'&&!barrier?state.nextCheck??0:Infinity
    const next=Math.max(Date.now()+50,state.cooldown,Math.min(due??Infinity,state.nextSweep,audit))
    yield* rpc(()=>this.ctx.storage.setAlarm(next))
  })
  private current(task:Task){
    return this.rows('SELECT 1 FROM github_work WHERE repo=? AND version=?',task.repo,task.version).length!==0
  }
  private readonly token=Effect.fn('github.authorize')({self:this},function*(this:GithubStudio,app:Registration,id:number){
    if(!this.access||this.access.until<Date.now()+120_000||this.access.installation!==id)
      this.access=yield* installationToken(this.env,app,id)
    return this.access.token
  })
  private finish(state:State){
    const {pending,parked}=this.pending()
    if(!pending||this.rows('SELECT 1 FROM github_work WHERE repo=0 AND due IS NULL').length){
      if(state.scanning&&!parked)state.lastSweep=Date.now()
      state.requested=null
      state.total=0
      state.scanning=false
    }
    this.save(state)
  }
  private readonly inventory=Effect.fn('github.inventory')({self:this},function*(this:GithubStudio,app:Registration,task:Task){
    const before=this.state()!
    this.access=undefined
    const installed=yield* findInstallation(this.env,app).pipe(Effect.catchIf(error=>error.status===404,()=>Effect.succeed(null)))
    const base=this.snapshot()??emptySnapshot(app.owner)
    if(!installed||installed.suspended_at){
      if(!this.current(task))return
      const state=this.state()!
      // A verified removal or suspension revokes GitHub visibility. An App
      // awaiting its first install must leave the original import available.
      if(state.installed&&this.snapshot()?.projects.length)this.replace(mergeProjects(base,[],[],Date.now()),'github')
      this.ctx.storage.transactionSync(()=>{
        this.rows('DELETE FROM github_work')
        this.rows('DELETE FROM github_member')
        state.phase=installed?'suspended':state.phase==='registered'?'registered':'removed'
        state.installed=null
        state.selection=null
        state.scanning=false
        state.nextSweep=Date.now()+sweepPeriod
        this.finish(state)
      })
      return
    }
    const bearer=yield* this.token(app,installed.id)
    const members=yield* listMembers(this.env,bearer,app,base)
    if(!this.current(task))return
    const prior=new Map(base.projects.map(p=>[p.id,p]))
    const coverage=new Map(this.rows<{repo:number;covered:number}>('SELECT repo,covered FROM github_member').map(m=>[m.repo,m.covered]))
    const state=this.state()!
    if(before.installed!==installed.id){
      delete state.nextCheck
      delete state.checked
      delete state.lastApplied
      delete state.checkError
    }
    const scan=!!(task.mask&(sweep|full))||before.installed!==installed.id
    const now=Date.now()
    const projects=members.map(m=>m.project)
    const ids=new Set(projects.map(p=>p.id))
    const active=new Set([...base.pulls,...base.runs].map(r=>r.projectId))
    // A rejected GitHub identity enqueues a membership recheck. An unchanged
    // listing is not a successful import and must not advance its timestamp.
    if(scan||!sameProjects(base.projects,projects))this.replace(mergeProjects(base,projects,[],now),'github')
    this.ctx.storage.transactionSync(()=>{
      this.rows('DELETE FROM github_work WHERE repo=0')
      this.rows('DELETE FROM github_member')
      for(const {project:p,node} of members){
        const id=Number(p.id.slice(3))
        const last=prior.get(p.id)
        const through=coverage.get(id)??0
        const changed=!last||p.name!==last.name||p.branch!==last.branch||p.updatedAt!==last.updatedAt||p.archived!==last.archived
        this.rows('INSERT INTO github_member VALUES(?,?,?)',id,node,through)
        const plan=engine.coverage({owned:true,known:!!last&&!!through,fresh:now-through<3_600_000,changed,
          active:active.has(p.id),rotate:false,incomplete:!through,force:!!(task.mask&full)||before.installed!==installed.id})
        if(scan||changed||!through)this.enqueue(state,id,metadata|(plan==='defer'?0:workflows),2,now)
      }
      for(const id of coverage.keys())if(!ids.has('gh-'+id))this.rows('DELETE FROM github_work WHERE repo=?',id)
      state.phase='connected'
      state.installed=installed.id
      state.selection=installed.repository_selection
      if(scan){state.scanning=true;state.total=members.length;state.nextSweep=now+sweepPeriod}
      this.finish(state)
    })
  })
  private readonly update=Effect.fn('github.update')({self:this},function*(this:GithubStudio,app:Registration,tasks:Task[]){
    const state=this.state()!
    const base=this.snapshot()
    if(!base||!state.installed||state.phase!=='connected')return yield* Effect.fail(new GithubFailure('Installation unavailable'))
    const projects=new Map(base.projects.map(p=>[p.id,p]))
    const members:Member[]=[]
    for(const task of tasks){
      const project=projects.get('gh-'+task.repo)
      const node=this.rows<{node:string}>('SELECT node FROM github_member WHERE repo=?',task.repo)[0]?.node
      if(!node||!project)return yield* Effect.fail(new GithubFailure('Project identity',409))
      members.push({project,node})
    }
    const plans=tasks.map(task=>{
      const row=this.rows<{plan:string}>('SELECT plan FROM github_focus WHERE repo=?',task.repo)[0]
      return row?decodeFocus(row.plan):null
    })
    const bearer=yield* this.token(app,state.installed)
    const until=Date.now()
    const updates=yield* openWork(this.env,bearer,members,base,plans)
    const previous=new Map(base.runs.map(r=>[r.id,r]))
    yield* Effect.forEach(tasks,(task,i)=>Effect.gen(function*(this:GithubStudio){
      if(!(task.mask&workflows))return
      const ids=plans[i]?.runs
      if(ids?.length){
        const runs=yield* readRunChanges(this.env,bearer,app.account,updates[i],previous,ids)
        if(runs){updates[i].runs=runs;return}
      }
      updates[i].runs=yield* readRuns(this.env,bearer,app.account,updates[i],previous,historySince(until),until)
    }.bind(this)),{concurrency:3,discard:true})
    // If scope changed while a request was in flight, recheck membership first.
    if(this.rows('SELECT 1 FROM github_work WHERE repo=0').length)return
    const fresh=tasks.map(task=>this.current(task))
    if(!fresh.some(Boolean))return
    this.replace(mergeProjects(base,base.projects,updates.filter((_,i)=>fresh[i]),Date.now()),'github')
    this.ctx.storage.transactionSync(()=>{
      const latest=this.state()!
      const at=Date.now()
      let received=0
      for(const [i,task] of tasks.entries())if(fresh[i]){
        const plan=plans[i]
        if(plan&&plan.received>=received){
          received=plan.received
          latest.lastApplied={event:plan.event,at:new Date(at).toISOString(),ms:Math.max(0,at-received)}
        }
        this.rows('DELETE FROM github_work WHERE repo=? AND version=?',task.repo,task.version)
        // Only a complete history can renew a project's scan coverage.
        if(task.mask&workflows&&!plan?.runs?.length)this.rows('UPDATE github_member SET covered=? WHERE repo=?',until,task.repo)
      }
      this.finish(latest)
    })
  })
  // GitHub does not automatically resend failed deliveries. Check only its
  // recent receipt metadata, plus the lightweight installation listing for
  // pushes that produced no check or PR event. Never request a redelivery.
  private readonly reconcileDeliveries=Effect.fn('github.reconcileDeliveries')({self:this},function*(this:GithubStudio,
    app:Registration,installed:number){
    const base=this.snapshot()
    if(!base)return yield* Effect.fail(new GithubFailure('Missing inventory'))
    const receipts=yield* deliveryIndex(this.env,app)
    const bearer=yield* this.token(app,installed)
    const members=yield* listMembers(this.env,bearer,app,base)
    const known=new Map(base.projects.map(p=>[p.id,p]))
    const changed=members.length!==known.size||members.some(({project:p})=>{
      const old=known.get(p.id)
      return !old||old.name!==p.name||old.updatedAt!==p.updatedAt||old.branch!==p.branch||
        old.archived!==p.archived||old.private!==p.private||old.fork!==p.fork
    })
    const state=this.state()!
    const now=Date.now()
    this.ctx.storage.transactionSync(()=>{
      this.rows('DELETE FROM github_delivery WHERE at<?',now-7*86_400_000)
      for(const delivery of receipts){
        const {guid,event,status_code:code,installation_id,repository_id:repo}=delivery
        const age=now-Date.parse(delivery.delivered_at)
        if(installation_id!==installed||!/^[-a-f0-9]{16,64}$/i.test(guid)||!(age>=30_000&&age<sweepPeriod)||
          (code&&code>=200&&code<300))continue
        const member=!!repo&&known.has('gh-'+repo)
        const mask=engine.githubEvent(event,true,true,member)
        if(!mask||this.rows('SELECT 1 FROM github_delivery WHERE id IN (?,?)',guid,'retry:'+guid).length)continue
        // A recovery receipt never impersonates a signed webhook. A later
        // original request must still be verified and accepted normally.
        this.rows('INSERT INTO github_delivery VALUES(?,?)','retry:'+guid,now)
        if(mask===membership)this.enqueue(state,0,mask,0)
        else if(repo&&member)this.enqueue(state,repo,mask,1)
        state.rechecks=(state.rechecks??0)+1
      }
      if(changed)this.enqueue(state,0,membership,0)
      state.checked=now
      state.nextCheck=now+this.checkInterval()
      state.checkError=null
      this.save(state)
    })
  })
  private checkInterval(){
    return this.env.GITHUB_TEST_ORIGIN&&!this.env.GITHUB_VAULT_ID?2000:300_000
  }
  private checkFailed(error:unknown){
    const state=this.state()!
    const failure=error instanceof GithubFailure?error:new GithubFailure('Recovery check')
    state.checkError=failure.operation+(failure.status?' (HTTP '+failure.status+')':'')
    state.nextCheck=Date.now()+Math.max(this.checkInterval(),failure.minimum*1000)
    if(failure.minimum)state.cooldown=Math.max(state.cooldown,Date.now()+failure.minimum*1000)
    if(failure.operation!=='Delivery index'&&[401,403,404].includes(failure.status)){
      this.access=undefined
      this.enqueue(state,0,membership,0)
    }
    this.save(state)
  }
  private failed(tasks:Task[],error:unknown){
    const state=this.state()!
    const failure=error instanceof GithubFailure?error:new GithubFailure(error instanceof Problem?'Snapshot validation':'Sync')
    const {operation,status,minimum}=failure
    if(status===401)this.access=undefined
    const now=Date.now()
    if(minimum)state.cooldown=Math.max(state.cooldown,now+minimum*1000)
    const reason=operation+(status?' (HTTP '+status+')':'')
    this.ctx.storage.transactionSync(()=>{
      for(const task of tasks)if(this.current(task)){
        const attempts=task.attempts+1
        const delay=engine.githubRetry(attempts,minimum)
        this.rows('UPDATE github_work SET due=?,attempts=?,error=? WHERE repo=? AND version=?',
          delay?now+1000*delay:null,attempts,reason,task.repo,task.version)
        if(task.repo&&attempts===1&&[301,302,404,409].includes(status))this.enqueue(state,0,membership,0)
      }
      this.finish(state)
    })
  }
  protected readonly githubAlarm=Effect.fn('github.alarm')({self:this},function*(this:GithubStudio){
    const app=this.registration()
    if(!app)return
    // Arm recovery before crossing the network. The next successful turn
    // shortens the alarm. A crash leaves the same version in durable storage.
    yield* rpc(()=>this.ctx.storage.setAlarm(Date.now()+90_000))
    const current=this.state()!
    const now=Date.now()
    if(current.nextSweep<=now&&current.cooldown<=now){
      current.nextSweep=now+sweepPeriod
      this.enqueue(current,0,full,0)
      this.save(current)
    }
    if(current.cooldown<=now){
      const head=this.rows<Task>('SELECT * FROM github_work WHERE repo=0')[0]
      const eligible=head?(head.due!==null&&head.due<=now?[head]:[]):
        this.rows<Task>('SELECT * FROM github_work WHERE due<=? ORDER BY priority,due,repo LIMIT 4',now)
      // Split failed batches to isolate a repository with a persistent error.
      const tasks=eligible[0]?.attempts?[eligible[0]]:eligible.filter(t=>!t.attempts)
      if(tasks.length){
        const effect=tasks[0].repo===0?this.inventory(app,tasks[0]):this.update(app,tasks)
        yield* effect.pipe(Effect.timeout('45 seconds'),Effect.catchCause(cause=>Effect.sync(()=>this.failed(tasks,Cause.squash(cause)))))
      }else if(!head&&current.phase==='connected'&&current.installed&&(current.nextCheck??0)<=now){
        yield* this.reconcileDeliveries(app,current.installed).pipe(Effect.timeout('30 seconds'),
          Effect.catchCause(cause=>Effect.sync(()=>this.checkFailed(Cause.squash(cause)))))
      }
    }
    yield* this.wake()
  })
}
