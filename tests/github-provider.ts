import * as Effect from 'effect/Effect'
import {createServer,type ServerResponse} from 'node:http'
import {createHash,createHmac,generateKeyPairSync,randomBytes,randomUUID,verify} from 'node:crypto'
import {once} from 'node:events'
import {strict as assert} from 'node:assert'
import {step} from './runtime.ts'

const permissions={actions:'read',checks:'read',deployments:'read',issues:'read',metadata:'read',pull_requests:'read',statuses:'read'}
export const events=['repository','workflow_run','workflow_job','check_run','check_suite','status','deployment','deployment_status',
  'pull_request','pull_request_review','issues','issue_comment']
export const owner={login:'sample',id:101,type:'User'}
export const installation={id:678,app_id:45,account:owner,repository_selection:'selected',suspended_at:null,permissions}
export const repo=(id:number)=>({id,name:'service-'+id,node_id:'N'+id,owner})
const response=(res:ServerResponse,data:unknown,status=200)=>{
  res.writeHead(status,{'Content-Type':'application/json'})
  res.end(JSON.stringify(data))
}

// Exercise the packaged Worker with a real RSA signing key, authenticated
// installation API and signed deliveries. This provider only runs on loopback.
export const githubProvider=Effect.fn('test.githubProvider')(function*(){
  const keys=generateKeyPairSync('rsa',{modulusLength:2048})
  const secret=randomBytes(32).toString('hex')
  const token=randomBytes(32).toString('hex')
  const vault=randomBytes(32).toString('base64url')
  const pem=keys.privateKey.export({type:'pkcs1',format:'pem'}).toString()
  const client='Iv1.test'
  const loginSecret=randomBytes(32).toString('hex')
  const userToken=randomBytes(32).toString('hex')
  const codes=new Map<string,{challenge:string;callback:string}>()
  const authorize=(url:string,origin:string,deny=false)=>{
    const request=new URL(url)
    assert.equal(request.origin,'https://github.com')
    assert.equal(request.pathname,'/login/oauth/authorize')
    const params=request.searchParams
    assert.deepEqual([...params.keys()].sort(),['allow_signup','client_id','code_challenge','code_challenge_method','redirect_uri','state'])
    assert.equal(params.get('client_id'),'Iv1.login')
    assert.equal(params.get('code_challenge_method'),'S256')
    assert.equal(params.get('allow_signup'),'false')
    const callback=origin+'/github/sign-in/callback'
    assert.equal(params.get('redirect_uri'),callback)
    const challenge=params.get('code_challenge')!
    const state=params.get('state')!
    assert.match(challenge,/^[\w-]{43}$/)
    assert.match(state,/^[\w-]{43}$/)
    const code=randomBytes(14).toString('hex')
    if(!deny)codes.set(code,{challenge,callback})
    return callback+'?state='+state+(deny?'&error=access_denied':'&code='+code)
  }
  const when=new Date(Date.now()-10000).toISOString()
  const sha='4'.repeat(40)
  const ciSecret=randomBytes(32).toString('hex')
  const ciPermissions={contents:'read',metadata:'read'}
  const grants=new Map<string,number>()
  const ci={owner:{...owner},permissions:{...ciPermissions} as Record<string,string>,head:'a'.repeat(40),feature:'6'.repeat(40),
    selection:'selected',installed:true,repos:[1,2],grants,defaultBranch:'main',repository:0,packageReads:0,
    installation:786,issues:0,revoked:0,failRef:false,omitRepositories:false,wrongScope:false,changed:false}
  const calls={loginConversions:0,exchanges:0,identities:0,conversions:0,tokens:0,audits:0,lists:0,graph:0,runs:0,singles:0,jobs:0,checks:0,status:0}
  const state={baseOid:'2'.repeat(40),viewer:{...owner},signInOwner:{...owner},loginGrants:{} as Record<string,string>,loginDown:false,
    ids:[1,2],title:'First issue',installation:true,partial:false,foreign:false,limit:false,
    failed:[] as {guid:string;installation_id:number;event:string;repository_id:number;status_code:number|null}[],
    deliveriesDown:false,pushed:when,extraRuns:[] as number[],wrongRun:false,wrongOwner:false,runAttempt:1,
    hold:false,suspended:false,partialChecks:false,success:false,grants:permissions as Record<string,string>,release:()=>{}}
  const issues=(id:number)=>({number:3,title:state.title+' '+id,author:{login:'user'},createdAt:when,updatedAt:when,
    comments:{totalCount:2},labels:{nodes:[{name:'bug'}]}})
  const graph=(id:number)=>({id:'N'+id,name:repo(id).name,databaseId:id,owner,primaryLanguage:{name:'Blood'},
    updatedAt:when,pushedAt:state.pushed,isPrivate:true,isArchived:false,
    issues:{totalCount:1,nodes:[issues(id)]},pullRequests:{totalCount:1,nodes:[{...issues(id),number:9,
      headRefName:'topic',baseRefName:'main',baseRefOid:state.baseOid,headRefOid:sha,isDraft:false,reviewDecision:'APPROVED',
      additions:10,deletions:1,changedFiles:2,mergeable:'MERGEABLE',
      }]},
    deployments:{totalCount:1,nodes:[{id:'D'+id,environment:'prod',commitOid:sha,createdAt:when,
      latestStatus:{state:'SUCCESS',createdAt:when},creator:{login:'user'}}]}})
  const run=(project:number,id:number)=>({id,repository:repo(project),workflow_id:project+90,
    name:'Build',display_title:'Smoke '+id,head_branch:'main',head_sha:sha,status:'completed',
    conclusion:state.runAttempt>1?'success':'failure',run_number:id,run_attempt:state.runAttempt,
    event:'push',created_at:when,updated_at:when,run_started_at:when})
  const api=createServer((req,res)=>{
    const body:string[]=[]
    req.setEncoding('utf8')
    req.on('data',chunk=>body.push(chunk))
    req.on('end',()=>{
      const path=(req.url??'').split('?')[0]
      const auth=req.headers.authorization?.replace(/^Bearer /,'')??''
      if(path==='/login/oauth/access_token'&&req.method==='POST'){
        calls.exchanges++
        const form=new URLSearchParams(body.join(''))
        const code=form.get('code')??''
        const pending=codes.get(code)
        codes.delete(code)
        const challenge=createHash('sha256').update(form.get('code_verifier')??'').digest('base64url')
        if(pending?.challenge!==challenge||form.get('redirect_uri')!==pending.callback||form.get('client_id')!=='Iv1.login'||
          form.get('client_secret')!==loginSecret||req.url!==path||auth||state.loginDown)
          return response(res,{error:'bad_verification_code',error_description:'do-not-leak-provider-error'})
        return response(res,{access_token:userToken,scope:'',refresh_token:'never-save-refresh',token_type:'bearer'})
      }
      if(path==='/user'&&req.method==='GET'&&auth===userToken){
        calls.identities++
        return response(res,{...state.viewer,email:'never-save-this@example.test'})
      }
      const input=body.length?JSON.parse(body.join('')):{}
      if(path==='/app-manifests/ci-setup-code/conversions'&&req.method==='POST'&&!auth)
        return response(res,{id:765,slug:'branchline-ci-sample',owner:ci.owner,client_id:'Iv1.ci',pem,
          permissions:ci.permissions,events:['push'],webhook_secret:ciSecret})
      const found=path.match(/^\/repos\/sample\/service-(\d+)(.*)$/)
      const repository=found?Number(found[1]):0
      if(auth.split('.').length===3){
        const [head,claims,signature]=auth.split('.')
        if(!verify('RSA-SHA256',Buffer.from(head+'.'+claims),keys.publicKey,Buffer.from(signature,'base64url')))
          return response(res,{},401)
        const {iss,iat,exp}=JSON.parse(Buffer.from(claims,'base64url').toString())
        if(iss==='Iv1.ci'){
          if(exp-iat>600||exp<Date.now()/1000||iat>Date.now()/1000)return response(res,{},401)
          if(!ci.installed||repository&&!ci.repos.includes(repository))return response(res,{},404)
          if(path==='/users/sample/installation'||found?.[2]==='/installation')return response(res,{
            ...installation,id:ci.installation,app_id:765,account:ci.owner,permissions:ci.permissions,repository_selection:ci.selection})
          if(path==='/app/installations/'+ci.installation+'/access_tokens'&&req.method==='POST'){
            assert.equal(input.repository_ids.length,1)
            const id=input.repository_ids[0]
            assert.ok(ci.repos.includes(id))
            assert.deepEqual(input,{repository_ids:[id],permissions:ciPermissions})
            const grant='ci-temporary-'+randomUUID()
            ci.issues++
            grants.set(grant,id)
            return response(res,{token:grant,expires_at:new Date(Date.now()+3600000).toISOString(),
              permissions:ci.permissions,repositories:ci.omitRepositories?undefined:[{id:ci.wrongScope?9999:id}]})
          }
          return response(res,{},404)
        }
      }
      if(grants.has(auth)){
        if(path==='/installation/token'&&req.method==='DELETE'){
          grants.delete(auth)
          ci.revoked++
          res.writeHead(204)
          return res.end()
        }
        if(path==='/installation/repositories')return response(res,{total_count:ci.wrongScope?2:1,repositories:[{id:grants.get(auth)}]})
        if(repository!==grants.get(auth)||req.method!=='GET')return response(res,{},403)
        if(found?.[2]==='')return response(res,{...repo(ci.repository||repository),archived:false,
          disabled:false,default_branch:ci.defaultBranch})
        if(found?.[2]==='/git/ref/heads/feature/agent')
          return response(res,{ref:'refs/heads/feature/agent',object:{sha:ci.feature,type:'commit'}})
        if(found?.[2]==='/git/ref/heads/main'){
          if(ci.failRef)return response(res,{},503)
          return response(res,{ref:'refs/heads/main',object:{sha:ci.head,type:'commit'}})
        }
        assert.equal(new URL(req.url!,'http://localhost').searchParams.get('ref'),ci.head)
        if(found?.[2]==='/contents'||found?.[2]==='/contents/apps/site'){
          const names=found[2]==='/contents'?['package.json','pnpm-lock.yaml']:['package.json','package-lock.json']
          return response(res,names.map(name=>({type:'file',name})))
        }
        if(['/contents/package.json','/contents/apps/site/package.json'].includes(found?.[2]??'')){
          ci.packageReads++
          return response(res,{type:'file',encoding:'base64',content:Buffer.from(JSON.stringify({
            scripts:{build:'echo never-return-code',test:'test 1 = 1','test:ci':'node test.js',lint:'eslint .'}
          })).toString('base64')})
        }
        return response(res,{},404)
      }
      if(path==='/app-manifests/login-setup-code/conversions'&&req.method==='POST'&&!auth){
        calls.loginConversions++
        return response(res,{id:543,owner:state.signInOwner,slug:'branchline-login-sample',client_id:'Iv1.login',
          permissions:state.loginGrants,events:[],client_secret:loginSecret,pem})
      }
      if(path==='/app-manifests/temporary-code/conversions'&&req.method==='POST'&&!auth){
        calls.conversions++
        return response(res,{id:45,slug:'branchline-test',owner,client_id:client,pem,permissions,events,
          webhook_secret:secret,client_secret:'never-retain-this'})
      }
      if(path==='/users/sample/installation'||path==='/app/installations/678/access_tokens'||path==='/app/hook/deliveries'){
        const [head,claims,signature]=auth.split('.')
        if(!signature||!verify('RSA-SHA256',Buffer.from(head+'.'+claims),keys.publicKey,Buffer.from(signature,'base64url')))
          return response(res,{},401)
        const {iss,iat,exp}=JSON.parse(Buffer.from(claims,'base64url').toString())
        if(iss!==client||exp-iat>600||exp<Date.now()/1000||iat>Date.now()/1000)return response(res,{},401)
        if(path==='/app/hook/deliveries'){
          assert.equal(req.method,'GET')
          assert.equal(req.url,'/app/hook/deliveries?per_page=100')
          calls.audits++
          if(state.deliveriesDown)return response(res,{},503)
          return response(res,state.failed.map(d=>({...d,delivered_at:new Date(Date.now()-60_000).toISOString()})))
        }
        if(!state.installation)return response(res,{},404)
        if(path.endsWith('/installation'))return response(res,{...installation,permissions:state.grants,suspended_at:state.suspended?when:null})
        if(req.method!=='POST')return response(res,{},405)
        assert.deepEqual(input,{permissions})
        calls.tokens++
        return response(res,{token,expires_at:new Date(Date.now()+3600000).toISOString(),permissions})
      }
      if(auth!==token)return response(res,{},401)
      if(path==='/installation/repositories'){
        calls.lists++
        const rows=state.ids.map(id=>({...repo(id),private:true,archived:false,fork:false,default_branch:'main',updated_at:when,
          owner:state.foreign?{...owner,id:909}:owner,pushed_at:state.pushed,language:'Blood'}))
        const page=Number(new URL(req.url!,'http://localhost').searchParams.get('page')??1)
        return response(res,{total_count:rows.length+Number(state.partial),repositories:rows.slice((page-1)*100,page*100)})
      }
      if(path==='/graphql'&&req.method==='POST'){
        calls.graph++
        assert.ok(!input.query.includes('commits('),'Private App must not dereference GitHub Commit')
        assert.equal((input.query.match(/{/g)??[]).length,(input.query.match(/}/g)??[]).length)
        if(state.limit){
          res.setHeader('Retry-After','4')
          return response(res,{},403)
        }
        const nodes=input.variables.ids.map((node:string)=>graph(Number(node.slice(1))))
        const send=()=>response(res,{data:{nodes}})
        if(state.hold){state.release=send;return}
        return send()
      }
      const evidence=path.match(/^\/repos\/sample\/service-(\d+)\/commits\/([a-f0-9]{40})\/(status|check-runs)$/)
      if(evidence&&req.method==='GET'){
        assert.equal(evidence[2],sha)
        if(evidence[3]==='status'){
          calls.status++
          return response(res,{sha,total_count:1,repository:repo(Number(evidence[1])),statuses:[{context:'Preview',state:'success'}]})
        }
        calls.checks++
        return response(res,{total_count:state.partialChecks?200:1,check_runs:[{head_sha:sha,name:'Checks',status:'completed',conclusion:state.success?'success':'failure'}]})
      }
      const m=path.match(/^\/repos\/sample\/service-(\d+)\/actions\/runs(.*)$/)
      if(m&&req.method==='GET'){
        const id=Number(m[1])
        const ids=id===1?[31,...state.extraRuns]:[id+30]
        if(!m[2]){
          calls.runs++
          return response(res,{total_count:ids.length,workflow_runs:ids.map(key=>run(id,key))})
        }
        const runId=Number(m[2].split('/')[1])
        if(m[2]==='/'+runId){
          calls.singles++
          if(!ids.includes(runId))return response(res,{},404)
          return response(res,run(state.wrongOwner?999:id,state.wrongRun?999:runId))
        }
        if(ids.includes(runId)&&m[2]==='/'+runId+'/attempts/'+state.runAttempt+'/jobs'){
          calls.jobs++
          return response(res,{jobs:[{name:'Type check',status:'completed',conclusion:state.runAttempt>1?'success':'failure',steps:[]}]})
        }
      }
      return response(res,{},404)
    })
  })
  yield* Effect.acquireRelease(Effect.sync(()=>api.listen(0,'127.0.0.1')),server=>Effect.sync(()=>{
    server.closeAllConnections()
    server.close()
  }))
  yield* step(signal=>once(api,'listening',{signal}))
  const address=api.address()
  if(!address||typeof address==='string')return yield* Effect.fail(Error('No GitHub test endpoint.'))
  const settings={origin:'http://127.0.0.1:'+address.port,vault}
  const deliver=(origin:string,event:string,payload:unknown,id=randomUUID(),corrupt=false)=>{
    const body=JSON.stringify(payload)
    const signature=createHmac('sha256',secret).update(body).digest('hex')
    return step(signal=>fetch(origin+'/github/webhook',{signal,method:'POST',headers:{
      'X-GitHub-Delivery':id,'X-GitHub-Event':event,'Content-Type':'application/json',
      'X-Hub-Signature-256':'sha256='+signature},body:corrupt?body+' ':body}))
  }
  const ciDelivery=(origin:string,event:string,payload:unknown,id=randomUUID(),corrupt=false)=>{
    const body=JSON.stringify(payload)
    const signature=createHmac('sha256',ciSecret).update(body).digest('hex')
    return step(signal=>fetch(origin+'/github/ci/webhook',{signal,method:'POST',headers:{
      'X-GitHub-Delivery':id,'X-GitHub-Event':event,'Content-Type':'application/json',
      'X-Hub-Signature-256':'sha256='+signature},body:corrupt?body+' ':body}))
  }
  function privateFields(value:unknown){
    const raw=JSON.stringify(value)
    for(const x of [secret,ciSecret,'ci-temporary-','never-return-code',token,vault,loginSecret,userToken,'never-save-this','never-save-refresh','do-not-leak-provider-error','PRIVATE KEY','never-retain-this','should-never-persist','sealed','webhook_secret'])
      assert.equal(raw.includes(x),false,'Credential or webhook body entered a public record')
  }
  return {ci,ciDelivery,settings,state,calls,deliver,privateFields,authorize}
})
