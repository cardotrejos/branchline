import * as Effect from 'effect/Effect'
import {workerTask} from './runtime'
import * as Cause from 'effect/Cause'
import * as S from 'effect/Schema'
import {profileQuery,profileOf} from '../shared/profile'
import {setupRequest} from './github'
import {projectRequest,type ProjectMessage} from '../shared/project-ci'
import {PipelineStudio} from './pipeline'
import {branchRequest,checkBranch,isSelf,production,repository,selfId,type PipelineMessage} from '../shared/pipeline'
import {githubStart,syncRequest} from '../shared/connection'
import {catalogQuery,searchSchema} from '../shared/catalog'
import {overviewQuery} from '../shared/overview'
import {engine} from './refresh'
import {manifest,stage,terminal,snapshotLimit} from '../shared/transfer'
import {check, digest, isLoopback, json, Problem, rpc, openRepo} from './common'
import type {Env} from './common'
import {checkTree,newProject,readProject} from './repositories'
import {compare} from './review'
import {runSchema,strict,type Pull} from '../shared/model'
import {readBody} from './request-body'

const requestText=(request:Request,maximum:number)=>readBody(request,maximum).pipe(
  Effect.mapError(error=>new Problem(error.status,error.message)))

const clean=S.Trim.check(S.isMinLength(1),S.isMaxLength(400))
const text=S.Trim.check(S.isMaxLength(8000))
const thread=S.Struct({projectId:clean,title:clean,body:text,kind:S.Literals(['issue','pull']),
  branch:S.optional(clean),base:S.optional(clean)})
const edit=S.Struct({id:clean,text:S.optional(text),open:S.optional(S.Boolean)})
const pin=S.Struct({id:clean,pinned:S.Boolean})
const projectInput=S.Struct({projectId:clean,branch:S.optional(clean),path:S.optional(S.String.check(S.isMaxLength(800))),
  scope:S.optional(S.Literals(['read','write'])),retryOf:S.optional(clean)})
const release=S.Struct({version:clean,runId:clean,deployer:S.optional(S.Literal('alchemy'))})

function parse(raw:string) {
  try {return JSON.parse(raw||'{}') as Record<string,unknown>}
  catch {throw new Problem(400,'Expected JSON.')}
}

export class Studio extends PipelineStudio {
  // RPC on the private Durable Object binding only. Never route this method
  // through the public fetch handler, even for an authenticated browser.
  pipeline(message:PipelineMessage){
    const before=this.revision
    return workerTask(this.receivePipeline(message).pipe(Effect.tap(()=>Effect.sync(()=>{
      if(before!==this.revision)this.notifyViews()
    }))))
  }
  projectPipeline(message:ProjectMessage){
    const before=this.revision
    return workerTask(this.receiveProject(message).pipe(Effect.ensuring(Effect.sync(()=>{
      if(before!==this.revision)this.notifyViews()
    }))))
  }
  private readonly readProfiles=Effect.fn('studio.profiles')({self:this},function*(this:Studio,raw:string){
    const query=yield* S.decodeUnknownEffect(profileQuery,strict)(parse(raw))
    const {projectId:id,runId,branch,sha,limit=12}=query
    check(this.nativeProjects().some(p=>p.id===id)||this.snapshot()?.projects.some(p=>p.id===id),
      404,'Project is no longer in the workspace.')
    const rows=this.nativeRuns().filter(r=>r.projectId===id&&(!runId||r.id===runId)&&
      (!branch||branch===r.branch)&&(!sha||sha===r.sha))
    return json(rows.sort((a,b)=>b.startedAt.localeCompare(a.startedAt)).slice(0,limit).map(profileOf))
  })
  private readonly handle=Effect.fn('studio.handle')({self:this},function*(this:Studio,req:Request){
    const url=new URL(req.url)
    const path=url.pathname
    const local=this.env.DEV_ONLY==='true' && isLoopback(url)
    const post=req.method==='POST'
    check(post||req.method==='GET',405,'Use GET or POST.')
    if(path==='/github/ci/webhook'&&post)return yield* this.ciHook(req)
    if(path.startsWith('/github/'))return yield* this.onGithub(req,url)
    if(post && path==='/auth/launch'){
      const source=req.headers.get('Origin')
      check(source && URL.canParse(source) && isLoopback(new URL(source)) &&
        req.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded') &&
        Number(req.headers.get('Content-Length')||9999)<512,403,'Use the studio sign-in command.')
      const code=new URLSearchParams(yield* requestText(req,511)).get('code')
      const accepted=yield* this.authorize('/api/auth/login',url,null,{code},req)
      return new Response(null,{status:303,headers:{location:'/', 'set-cookie':accepted.headers.get('set-cookie')!, 'cache-control':'no-store'}})
    }
    check(!req.headers.get('Origin') || req.headers.get('Origin')===url.origin,403,'Use the Branchline workspace.')
    if(post)check(req.headers.get('Content-Type')?.split(';')[0]==='application/json' && req.headers.get('X-Branchline')==='1',
      403,'Expected an application request.')
    const admin=path.startsWith('/admin/')
    const session=yield* this.fromCookie(req)
    if(!admin && !path.startsWith('/api/auth/')) check(local||session,401,'Sign in to open this workspace.')
    const max=admin?snapshotLimit:128*1024
    const raw=post?yield* requestText(req,max):''
    if (admin) {
      yield* this.admin(req,url,raw)
      if(path==='/admin/branch-checks'&&post){
        const {branch,sha,comparePreview}=yield* S.decodeUnknownEffect(branchRequest,strict)(parse(raw))
        const binding=this.env.REPOS
        check(binding,409,'Private Git unavailable.')
        const project=this.nativeProjects().find(p=>p.id===selfId)
        const repo=yield* openRepo(binding,repository)
        const info=yield* rpc(()=>repo.info())
        check(project&&isSelf(project)&&info.id===project.repositoryId&&info.defaultBranch===production&&
          !info.source&&!info.readOnly,409,'The production repository identity changed.')
        const name='refs/heads/'+branch
        const listing=yield* rpc(()=>repo.listRefs({prefix:name}))
        check(listing.refs.find(r=>r.name===name)?.hash===sha,409,'The pushed branch has moved.')
        const run=this.ctx.storage.transactionSync(()=>this.enqueueChecks(branch,sha,undefined,comparePreview))
        check(!!run.comparePreview===!!comparePreview,409,'This revision already has a different checks plan.')
        return json({id:run.id,number:run.number,attempt:run.attempt,branch,sha,comparePreview:run.comparePreview},202)
      }
      if(path==='/admin/profiles'&&post)return yield* this.readProfiles(raw)
      if(path==='/admin/ticket' && post)return yield* this.issueCode()
      if(path==='/admin/github/sync'&&post){
        const {full}=yield* S.decodeUnknownEffect(syncRequest,strict)(parse(raw))
        return yield* this.refreshCloud(!!full)
      }
      // The staged import harness is only available in local workerd.
      if(path==='/admin/import'||path.startsWith('/admin/refresh/'))
        check(isLoopback(url)&&!this.cloud,409,'GitHub metadata is managed by the private App.')
      if(path==='/admin/import' && post)return json(this.replace(parse(raw)))
      if(post&&path==='/admin/refresh/start')return json(this.beginRefresh('cli'))
      if(post&&path==='/admin/refresh/plan')return json(this.prepare(yield* S.decodeUnknownEffect(manifest,strict)(parse(raw))))
      if(post&&path==='/admin/refresh/stage')return json(yield* this.stage(yield* S.decodeUnknownEffect(stage,strict)(parse(raw))))
      if(post&&(path==='/admin/refresh/publish'||path==='/admin/refresh/fail')){
        const {generation}=yield* S.decodeUnknownEffect(terminal,strict)(parse(raw))
        return json(path.endsWith('/fail')?this.failRefresh(generation):yield* this.publish(generation))
      }
      if(path==='/admin/export' && post)return json(this.archive())
      if(path==='/admin/restore' && post)return json(this.restore(parse(raw)))
      if(path==='/admin/release' && post){
        const {version,runId,deployer}=yield* S.decodeUnknownEffect(release,strict)(parse(raw))
        return json(this.recordRelease(version,runId,deployer))
      }
      if(path==='/admin/status' && post){
        let git='disabled'
        const repos=this.env.REPOS
        if(repos)git=yield* rpc(()=>repos.list({limit:1})).pipe(
          Effect.match({onSuccess:()=>'available',onFailure:()=>'unavailable'}))
        const imported=this.snapshot()
        const published=this.publication()
        return json({git,local,pipeline:this.latestPipeline(),github:this.connection(true),githubSignIn:this.loginAccess(url.origin),publication:{generation:published.generation,parts:published.parts.length,written:published.written,
          received:published.received,total:published.parts.reduce((n,p)=>n+p.bytes,0)||published.received},version:this.env.CF_VERSION_METADATA.id,bundle:this.env.BRANCHLINE_BUNDLE_SHA256,releases:this.releases().length,ownerProjects:imported?.projects.length??0,
          lastImport:imported?.syncedAt??null,storageBytes:this.ctx.storage.sql.databaseSize,
          runs:this.nativeRuns().length,sync:this.syncStatus()})
      }
      if(path==='/admin/connect' && req.headers.get('Upgrade')?.toLowerCase()==='websocket'){
        // End pre-migration clients cleanly so they do not loop on reconnect.
        const pair=new WebSocketPair()
        this.ctx.acceptWebSocket(pair[1],['retired'])
        pair[1].close(1000,'Sync now runs on Cloudflare.')
        return new Response(null,{status:101,webSocket:pair[0]})
      }
      if(path==='/admin/run' && post){
        const run=yield* S.decodeUnknownEffect(runSchema,strict)(parse(raw))
        check(!run.runner&&run.source==='local' && run.id.startsWith('local-'),400,'Expected a local check.')
        if(run.projectId!=='local-branchline')check(this.snapshot()?.projects.some(p=>p.id===run.projectId),400,'Unknown project.')
        return json(this.recordRun(run))
      }
      throw new Problem(404,'Unknown owner operation.')
    }
    if(path==='/api/auth/methods'&&!post)return json({github:!!this.loginAccess(url.origin).slug,...this.buttonStatus()})
    if(path==='/api/auth/github'&&post){
      const {next}=yield* S.decodeUnknownEffect(githubStart,strict)(parse(raw))
      return yield* this.startLogin(url.origin,next,req)
    }
    if(path.startsWith('/api/auth/')&&post){
      const response=yield* this.authorize(path,url,session,parse(raw),req)
      if(path==='/api/auth/logout'||path==='/api/auth/revoke')this.closeViews()
      return response
    }
    if(path==='/api/profiles'&&post)return yield* this.readProfiles(raw)
    if(path==='/api/events'&&!post){
      check(req.headers.get('Origin')===url.origin,403,'Use the Branchline workspace.')
      check(req.headers.get('Upgrade')?.toLowerCase()==='websocket',400,'Expected a WebSocket upgrade.')
      const pair=new WebSocketPair()
      this.ctx.acceptWebSocket(pair[1],['view'])
      pair[1].serializeAttachment({kind:'view',session,local})
      return new Response(null,{status:101,webSocket:pair[0]})
    }
    if((path==='/api/workspace'||path==='/api/overview'||path==='/api/catalog')&&!post){
      // Evaluate only after authentication. Responses remain private and the
      // browser keeps its last projection in memory until the owner signs out.
      const params=url.searchParams
      const project=params.get('project')??''
      const focus=path!=='/api/workspace'&&params.has('focus')?parse(params.get('focus')!):null
      const query=path==='/api/overview'?yield* S.decodeUnknownEffect(overviewQuery,strict)({
        project,kind:params.get('kind')??'',days:params.get('days')??'14',take:params.get('take')??'7',focus
      }):null
      const list=path==='/api/catalog'?yield* S.decodeUnknownEffect(catalogQuery,strict)({
        page:params.get('page'),project,focus,tab:params.get('tab')??'',q:params.get('q')??'',
        period:params.get('period')??'',date:params.get('date')??'',status:params.get('status')??'',
        offset:Number(params.get('offset')??0)
      }):null
      const ci=!this.env.BRANCHLINE_INSTALL&&!!list&&(list.page==='project'||list.page==='projects')&&params.get('ci')==='1'
      const representation=query||list?yield* digest(JSON.stringify(query??list)+(ci?'ci':'')):'workspace'
      if(!local)check(session&&this.activeSession(session),401,'Sign in to open this workspace.')
      const etag=this.viewTag((local?'local-':'')+representation)
      if(req.headers.get('If-None-Match')===etag)
        return new Response(null,{status:304,headers:{etag,'Cache-Control':'private, no-store'}})
      const view=query?this.overview(local,query):list?this.projectCatalog(local,list,ci):null
      if(!view)return json(this.dashboard(local),200,{etag})
      const directory=this.directoryTag()
      const reuse=directory===req.headers.get('X-Branchline-Directory')
      return json(reuse?{...view,options:[]}:view,200,{
        etag,Vary:'X-Branchline-Directory','X-Branchline-Directory':directory,
        'X-Branchline-Reuse':reuse?'1':'0'
      })
    }
    if(path==='/api/passkeys'&&!post){
      check(session&&this.activeSession(session),401,'Sign in before managing passkeys.')
      return json(this.passkeyAccess(session,url.origin))
    }
    if(path==='/api/github/sign-in'&&!post)return json(this.loginAccess(url.origin))
    if(path==='/api/github'&&!post)return json(this.connection(url.searchParams.get('version')==='2'))
    if(path==='/api/status'&&!post)return json(this.syncReport())
    check(post,404,'No such resource.')
    const body=parse(raw)
    check(!path.startsWith('/api/ci/'),404,'Unknown CI operation.')
    if(path==='/api/ci'){
      check(!this.env.BRANCHLINE_INSTALL,409,'Personal installations only read GitHub metadata.')
      check(session&&this.activeSession(session),401,'Sign in to manage project CI.')
      return yield* this.controlProject(session,url.origin,yield* S.decodeUnknownEffect(projectRequest,strict)(body))
    }
    if(path==='/api/search'){
      const {q}=yield* S.decodeUnknownEffect(searchSchema,strict)(body)
      return json(this.search(local,q))
    }
    if(path==='/api/github/sign-in/register')return yield* this.registerApp(session,url.origin,undefined,true)
    if(path==='/api/github/register'){
      const {owner}=yield* S.decodeUnknownEffect(setupRequest,strict)(body)
      return yield* this.registerApp(session,url.origin,owner)
    }
    if(path==='/api/sync'){
      const {full}=yield* S.decodeUnknownEffect(syncRequest,strict)(body)
      return yield* this.refreshCloud(!!full)
    }
    if(path==='/api/pin'){
      const {id,pinned}=yield* S.decodeUnknownEffect(pin)(body)
      return json({pins:this.pin(id,pinned)})
    }
    if(path==='/api/threads/edit'){
      const options=yield* S.decodeUnknownEffect(edit)(body)
      return json(this.editThread(options.id,options.text,options.open))
    }
    const binding=this.env.REPOS
    check(binding,409,'Cloudflare Artifacts is unavailable in this environment.')
    if(path==='/api/projects'){
      const name=yield* S.decodeUnknownEffect(clean)(body.name)
      const project=yield* newProject(binding,name)
      this.updateProject(project)
      return json(project,201)
    }
    const input=yield* S.decodeUnknownEffect(projectInput)(body)
    const project=this.nativeProjects().find(p=>p.id===input.projectId && p.source==='artifacts')
    check(project,404,'Choose a Branchline repository.')
    const repo=yield* openRepo(binding,project.name)
    const info=yield* rpc(()=>repo.info())
    check(isSelf(project)?project.repositoryId===info.id&&info.defaultBranch===production&&!info.source&&!info.readOnly:
      'cf-'+info.id===project.id,409,'The repository identity changed.')
    if(path==='/api/compare'){
      const id=yield* S.decodeUnknownEffect(clean)(body.id)
      const proposal=this.threads().find(t=>t.kind==='pull'&&t.projectId===project.id&&t.id===id)
      const pull=this.get<Pull[]>('pulls',[]).find(p=>p.id===id&&p.projectId===project.id)
      check(proposal&&pull,404,'Pull request unavailable.')
      return json(yield* compare(repo,proposal,pull,input.path))
    }
    if(path==='/api/threads'){
      const fields=yield* S.decodeUnknownEffect(thread)(body)
      if(fields.kind==='issue')return json(this.createThread(fields.kind,project,fields.title,fields.body),201)
      const {branch,base}=fields
      check(branch&&base&&branch!==base,400,'Choose two different branches.')
      const {refs}=yield* rpc(()=>repo.listRefs({prefix:'refs/heads/'}))
      const head=refs.find(r=>r.shortName===branch)?.hash
      const target=refs.find(r=>r.shortName===base)?.hash
      check(head&&target&&head!==target,409,'Choose branches with different commits.')
      return json(this.createThread(fields.kind,project,fields.title,fields.body,{branch,base,head,target}),201)
    }
    if(path==='/api/repository'){
      const result=yield* readProject(repo,input.branch,input.path)
      if(isSelf(project))result.project={...project,head:result.project.head,updatedAt:result.project.updatedAt}
      this.updateProject(result.project)
      return json(result)
    }
    if(path==='/api/file'){
      check(input.branch&&input.path,400,'Missing path or commit.')
      const file=yield* rpc(()=>repo.readFile({ref:input.branch!,path:input.path!}))
      check(file,404,'No such file.')
      check(file.size<=128000,413,'Preview supports text files up to 128 KB.')
      const content=yield* rpc(()=>file.text())
      check(!content.includes('\0'),415,'Binary files cannot be previewed.')
      return json({content})
    }
    if(path==='/api/access'){
      check(input.scope,400,'Choose a scope.')
      const token=yield* rpc(()=>repo.createToken(input.scope!,900))
      return json({remote:info.remote,token:token.plaintext.split('?')[0],expiresAt:token.expiresAt})
    }
    if(path==='/api/checks'){
      const retry=input.retryOf?this.nativeRuns().find(r=>r.id===input.retryOf):undefined
      check(!input.retryOf||retry,404,'That attempt is unavailable.')
      if(isSelf(project)&&(input.branch??project.branch)===production){
        const main=(yield* rpc(()=>repo.listRefs({prefix:'refs/heads/main'}))).refs.find(r=>r.name==='refs/heads/main')
        check(main?.hash,409,'The production branch is unavailable.')
        return json(this.ctx.storage.transactionSync(()=>this.enqueuePipeline(main.hash,input.retryOf)),202)
      }
      if(isSelf(project)){
        const branch=yield* S.decodeUnknownEffect(checkBranch)(input.branch)
        const name='refs/heads/'+branch
        const listing=yield* rpc(()=>repo.listRefs({prefix:name}))
        const ref=listing.refs.find(r=>r.name===name)
        check(ref?.hash,409,'The selected branch is unavailable.')
        return json(this.ctx.storage.transactionSync(()=>this.enqueueChecks(branch,ref.hash,input.retryOf)),202)
      }
      let namespace=this.get<string>('manifestScope','')
      if(!namespace){namespace=crypto.randomUUID();this.set('manifestScope',namespace)}
      const scope=namespace+'-'+this.env.CF_VERSION_METADATA.id
      const run=yield* checkTree(engine,repo,project,input.branch??project.branch,retry,
        {scope,history:this.nativeRuns(),disabled:this.get('manifestDisabled',false)})
      if(run.jobs.some(j=>j.prediction==='shadow mismatch'))this.set('manifestDisabled',true)
      return json(this.recordRun(run),201)
    }
    return yield* Effect.fail(new Problem(404,'Unknown action.'))
  },Effect.scoped)

  private closeViews(){
    for(const socket of this.ctx.getWebSockets('view')){
      const session=socket.deserializeAttachment()?.session
      if(session&&!this.activeSession(session)){
        try{socket.close(4001,'Signed out')}catch{/* already closed */}
      }
    }
  }
  private notifyViews(){
    // A notification carries no workspace data. The subsequent conditional
    // read always re-enters the authenticated HTTP path.
    const active=new Map<string,boolean>()
    for(const socket of this.ctx.getWebSockets('view')){
      if(socket.readyState!==WebSocket.OPEN)continue
      const {session,local}=socket.deserializeAttachment()??{}
      if(session&&!active.has(session))active.set(session,this.activeSession(session))
      try{
        if(active.get(session)||(local&&this.env.DEV_ONLY==='true'))socket.send('changed')
        else socket.close(4001,'Signed out')
      }catch{/* A disconnected viewer must not affect publication. */}
    }
  }
  override alarm(){
    const before=this.revision
    return workerTask(this.githubAlarm().pipe(Effect.ensuring(Effect.sync(()=>{
      if(before!==this.revision)this.notifyViews()
    }))))
  }
  override fetch(req:Request){
    const before=this.revision
    return serve(req,this.handle(req).pipe(Effect.tap(()=>Effect.sync(()=>{
      if(before!==this.revision)this.notifyViews()
    }))))
  }
  override webSocketMessage(socket:WebSocket){
    if(socket.deserializeAttachment()?.kind!=='view')socket.close(1000,'Sync now runs on Cloudflare.')
  }
  override webSocketClose(socket:WebSocket,code:number){
    socket.close(code===1000?1000:1001)
  }
}
// HTTP and alarm entry points own the Effect runtime. Never serialize an exception or a provider response.
function serve<E>(req:Request,program:Effect.Effect<Response,E>){
  return workerTask(program.pipe(Effect.catchCause(cause=>Effect.sync(()=>{
    const error=Cause.squash(cause)
    if(error instanceof Problem)return json({error:error.message},error.status)
    if(S.isSchemaError(error))return json({error:'Check the submitted fields.'},400)
    const code=error&&typeof error==='object'&&'code' in error?String(error.code):''
    if(['ALREADY_EXISTS','REPO_ALREADY_EXISTS','NAME_IN_USE'].includes(code))return json({error:'That repository name is already in use.'},409)
    if(code==='NOT_FOUND')return json({error:'Repository not found.'},404)
    if(code==='INVALID_INPUT'||code==='INVALID_REPO_NAME')return json({error:'Invalid Git operation.'},400)
    console.error('Request failed',new URL(req.url).pathname,code,error instanceof Error?error.name:'Unknown')
    return json({error:'The request failed. Please retry.'},500)
  }))))
}

const routeRequest=Effect.fn('edge.fetch')(function*(req:Request,env:Env){
    const url=new URL(req.url)
    const route=url.pathname
    if(route.startsWith('/api/')||route.startsWith('/admin/')||route.startsWith('/github/')||route==='/auth/launch'){
      return yield* rpc(()=>env.STUDIO.get(env.STUDIO.idFromName('studio')).fetch(req))
    }
    if(route==='/health')return json({ok:true})
    const original=yield* rpc(()=>env.ASSETS.fetch(req))
    const response=new Response(original.body,original)
    response.headers.set('X-Content-Type-Options','nosniff')
    response.headers.set('X-Frame-Options','DENY')
    response.headers.set('Referrer-Policy','no-referrer')
    response.headers.set('X-Robots-Tag','noindex, nofollow, noarchive')
    response.headers.set('Content-Security-Policy',`default-src 'self'; connect-src 'self' ${url.protocol==='https:'?'wss':'ws'}://${url.host}; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self' https://github.com; object-src 'none'; frame-ancestors 'none'`)
    return response
})

export default {
  fetch(req:Request,env:Env){return serve(req,routeRequest(req,env))}
} satisfies ExportedHandler<Env>
