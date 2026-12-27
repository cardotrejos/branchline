import {createHash,randomUUID} from 'node:crypto'
import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import {attempt,capture,childExit,io,missing,required,runCli,stateDir} from './runtime.ts'
import {mkdir,readFile,writeFile,readdir} from 'node:fs/promises'
import {createEngine,executePlan,workflows} from '../shared/engine.ts'
import type {Run} from '../shared/model.ts'
import {decodeRun} from '../shared/model.ts'
import {admin,destination} from './owner.ts'
import {commands as steps} from '../shared/pipeline.ts'
import {profileOf} from '../shared/profile.ts'
import {readProfile,flag} from './profile.ts'
import {follow,showPlan,targets,worktree} from './agent.ts'
import {previewMode,runPreview} from './distribute.ts'
import {benchmark} from './benchmark.ts'
import {showCandidate} from './candidate.ts'
import {releaseDigest} from './artifact.ts'

const inputArgs=process.argv.slice(2)
const args:string[]=[]
for(let i=0;i<inputArgs.length;i++){
  const arg=inputArgs[i]
  if(/^--(step|project|format|ref|sha|budget|run|timeout|base|repo|exclude|expect|previous|event|pairs)$/.test(arg)&&
    inputArgs[i+1]&&!inputArgs[i+1].startsWith('--'))args.push(arg+'='+inputArgs[++i])
  else args.push(arg)
}
const command=args[0]||'plan'
const json=args.includes('--json')||flag(args,'format')==='json'
const root=stateDir+'/runs'
const record=(name:string)=>io(()=>readFile(root+'/'+name,'utf8')).pipe(
  Effect.flatMap(raw=>attempt(()=>decodeRun(JSON.parse(raw)))))
const git=(...args:string[])=>capture('git',args).pipe(Effect.map(value=>value.trim()))
const inventory=Effect.fn('ci.inventory')(function*(){
  const names=yield* io(()=>readdir(root)).pipe(Effect.catchIf(missing,()=>Effect.succeed([] as string[])))
  const runs=yield* Effect.forEach(names.filter(f=>/^local-[a-f0-9-]+\.json$/.test(f)),record,{concurrency:8})
  return runs.sort((a,b)=>b.startedAt.localeCompare(a.startedAt))
})
const inputs=Effect.fn('ci.inputs')(function*(){
  const commit=yield* git('rev-parse','--verify','HEAD').pipe(Effect.orElseSucceed(()=>''))
  const names=yield* git('ls-files','-z','--cached','--others','--exclude-standard','--',
    'blood','scripts','runner','infra','alchemy.run.ts','worker','shared','src','tests','public','index.html','tsconfig.json','package.json','package-lock.json','cloudflare','vite.config.ts','playwright.config.ts')
  const hash=createHash('sha256').update(JSON.stringify([commit,process.version,process.platform,process.arch,previewMode(args),steps,workflows.verify]))
  for(const name of names.split('\0').filter(Boolean).sort()){
    hash.update(name+'\0')
    const contents=yield* io(()=>readFile(name)).pipe(Effect.catchIf(missing,()=>Effect.succeed(undefined)))
    hash.update(contents?createHash('sha256').update(contents).digest():'missing')
  }
  const fingerprint=hash.digest('hex')
  const dirty=!!(yield* git('status','--porcelain','--untracked-files=normal'))
  return {commit,dirty,fingerprint,sha:dirty||!commit?fingerprint.slice(0,40):commit}
})
const runCheck=Effect.fn('ci.job')(function*(index:number,engine:ReturnType<typeof createEngine>){
  const [bin,...argv]=steps[index]
  if(!bin)return {ok:true,detail:'All required jobs passed.'}
  if(!json)yield* Console.log('→ '+workflows.verify[index])
  if(index===4){
    const preview=yield* runPreview(engine,previewMode(args),json)
    return {ok:preview.suites.every(s=>s.state==='passed'),preview,detail:'Integration, browser and GitHub suites.'}
  }
  return yield* childExit(bin,argv,{stdio:json?'ignore':'inherit',timeout:240000,
    env:{...process.env,WRANGLER_HIDE_BANNER:'true',WRANGLER_SEND_METRICS:'false'}}).pipe(
      Effect.match({
        onFailure:error=>({ok:false,detail:error.name==='TimeoutError'?'Check timed out.':'Could not start '+bin+'. Check the local toolchain.'}),
        onSuccess:({code,signal})=>({ok:code===0,detail:[bin,...argv].join(' ')+(signal?' stopped.':' exited with code '+code+'.')})
      }))
})
const print=(value:unknown)=>json?Console.log(JSON.stringify(value)):Console.table(value)

runCli(Effect.gen(function*(){
  yield* required(!args.includes('--balanced')||!args.includes('--baseline'),'Select a single preview mode.')
  const binary=yield* io(()=>readFile('shared/engine.wasm'))
  const engine=yield* attempt(()=>createEngine(new WebAssembly.Module(binary)))
  if(command==='benchmark')return yield* benchmark(engine,args,json,inputs)
  if(command==='candidate')return yield* showCandidate(engine,binary,args,json)
  if(command==='plan')return yield* showPlan(engine,args,json)
  if(command==='doctor')return yield* print(yield* worktree(flag(args,'base')))
  if(args.includes('--runner'))return yield* Effect.fail(Error('Personal installations do not provision runners.'))
  if(command==='follow')return yield* follow(args,json)
  if(command==='profile'||command==='list'&&args.includes('--cloud'))
    return yield* readProfile(args,args.includes('--cloud')?[]:yield* inventory())
  const history=yield* inventory()
  if(command==='list'){
    yield* print(history.map(r=>({id:r.id,attempt:r.attempt,result:r.state,time:r.startedAt,seconds:r.duration})))
    return
  }
  if(command!=='run'&&command!=='retry'&&command!=='deploy')return yield* Effect.fail(Error('Use plan, doctor, run, retry, list, follow, candidate, benchmark or profile.'))
  if(command==='deploy'&&args.includes('--local'))return yield* Effect.fail(Error('Use npm run verify for a local preview.'))
  const goals=command==='run'?yield* targets(args.slice(1)):32
  if(command==='deploy'&&args.slice(1).some(a=>!a.startsWith('--')||a==='--build-only'))
    return yield* Effect.fail(Error('A deployment requires the complete verification graph.'))
  const input=yield* inputs()
  const prior=command==='retry'?history.find(r=>!args[1]||args[1].startsWith('--')||args[1]===r.id):undefined
  if(command==='retry'&&(!prior||prior.fingerprint!==input.fingerprint))return yield* Effect.fail(Error('No matching attempt. Inputs changed or run not found. Start a fresh run.'))
  if(prior&&prior.jobs?.length!==6)return yield* Effect.fail(Error('Repeat a named check with run <goal>. Retry requires a complete plan.'))
  const startedAt=new Date().toISOString()
  let artifact=prior?.artifact && prior.artifact===(yield* releaseDigest())?prior.artifact:undefined
  const reusable=prior?.jobs?.filter(job=>artifact||job.name!==workflows.verify[3]).map(job=>({...job,producer:job.producer??prior.id}))
  const jobs=yield* executePlan(engine,'verify',index=>Effect.gen(function*(){
    const job=yield* runCheck(index,engine)
    if(job.ok&&index===0&&!(yield* io(()=>readFile('shared/engine.wasm'))).equals(binary))
      return {ok:false,detail:'Blood policy changed. Restart verification with the rebuilt engine.'}
    if(job.ok&&index===3){
      artifact=yield* releaseDigest()
      if(!artifact)return {ok:false,detail:'The dashboard build did not produce assets.'}
    }
    return job
  }),reusable,goals)
  const after=yield* inputs()
  const stable=after.fingerprint===input.fingerprint && (!artifact||artifact===(yield* releaseDigest()))
  if(!stable)Object.assign(jobs.at(-1)!,{state:'failed',detail:'Inputs or assets changed during the run. Start a fresh run.'})
  const updatedAt=new Date().toISOString()
  const run:Run={id:'local-'+randomUUID(),projectId:'local-branchline',source:'local',executor:'effect',title:input.dirty||!input.commit?'Working tree checks':'Branchline verification',
    sha:input.sha,branch:(yield* git('branch','--show-current'))||'detached',number:prior?.number??(1+Math.max(0,...history.map(r=>r.number))),
    attempt:(prior?.attempt??0)+1,event:prior?'retry':'manual',startedAt,updatedAt,fingerprint:stable?input.fingerprint:'unstable',retryOf:prior?.id,artifact,
    duration:Math.ceil((Date.parse(updatedAt)-Date.parse(startedAt))/1000),jobs,
    name:goals===32?'Branchline verification':'Local checks · '+jobs.at(-1)!.name,state:jobs.every(j=>j.state==='passed')?'passed':'failed'}
  yield* io(()=>mkdir(root,{mode:0o700,recursive:true}))
  const serialized=yield* attempt(()=>JSON.stringify(decodeRun(run)))
  yield* io(()=>writeFile(root+'/'+run.id+'.json',serialized,{mode:0o600,flag:'wx'}))
  if(json)yield* print(flag(args,'format')==='json'?profileOf(run):run)
  else{
    yield* print(jobs.map(j=>({job:j.name,result:j.state,seconds:j.duration,reused:j.reused??false})))
    yield* Console.log(run.id,run.state)
  }
  if(command==='deploy'&&run.state==='passed'){
    const {deployVerified}=yield* io(()=>import('./deploy.ts'))
    const {cloudflare}=yield* io(()=>import('../infra/cloudflare.ts'))
    yield* deployVerified(run).pipe(Effect.provide(cloudflare))
  }else if(args.includes('--publish')){
    const origin=yield* destination()
    yield* admin(origin,'/admin/run',run)
    if(!json)yield* Console.log('Summary saved to Branchline.')
  }
  if(run.state!=='passed')process.exitCode=1
}))
