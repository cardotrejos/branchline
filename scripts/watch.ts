import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import * as S from 'effect/Schema'
import * as Redacted from 'effect/Redacted'
import {readFile} from 'node:fs/promises'
import {parseArgs} from 'node:util'
import {createEngine,watchGoals} from '../shared/engine.ts'
import {attempt,capture,io,required} from './runtime.ts'
import {githubClient,identify,snapshot,type GitHub,type Snapshot} from './watch-api.ts'
import {listen,type Notice} from './watch-stream.ts'

const help=String.raw`branchline watch <PR-123 | 123 | OWNER/REPO#123 | GitHub PR URL>

Wait for a change to one of your personal GitHub pull requests.
Uses GH_TOKEN, GITHUB_TOKEN or gh auth login. No Cloudflare setup needed.

  -R, --repo OWNER/REPO  Repository for a number (defaults to GitHub origin)
      --until GOAL       change (default), checks, review, approval or merged
      --follow           Emit initial state and each change until stopped
      --json             One JSON object per observation on stdout
      --poll             Skip Event Streams and use REST
      --interval 30s     Poll interval, 10s to 1h
      --timeout 30m      Overall deadline, 1s to 24h

Exit 0 on match, 1 on error, 2 on failed or canceled CI, 3 on early closure,
8 on timeout. Review and approval wait for a new submission.`

const duration=Effect.fn('watch.duration')(function*(input:string,min:number,max:number){
  const m=/^([1-9]\d*)([smh]?)$/.exec(input)
  const seconds=m?Number(m[1])*(m[2]==='h'?3600:m[2]==='m'?60:1):0
  yield* required(seconds>=min&&seconds<=max,'Expected a duration between '+min+'s and '+max+'s.')
  return seconds*1000
})
const repoPattern=/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/
const goalSchema=S.Literals(watchGoals)
export const parseWatch=Effect.fn('watch.options')(function*(args:string[]){
  const {values:v,positionals:p}=yield* attempt(()=>parseArgs({args,strict:true,allowPositionals:true,options:{
    repo:{type:'string',short:'R'},until:{type:'string'},interval:{type:'string'},timeout:{type:'string'},
    poll:{type:'boolean'},json:{type:'boolean'},follow:{type:'boolean'}
  }})).pipe(Effect.mapError(()=>Error('Invalid watch options. Run branchline watch --help.')))
  const input=p[0]??''
  const full=/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)\/?$/.exec(input)??/^([^#]+)#([1-9]\d*)$/.exec(input)
  const number=Number(full?.[2]??/^(?:PR-|#)?([1-9]\d*)$/i.exec(input)?.[1])
  yield* required(p.length===1&&Number.isSafeInteger(number)&&!(full&&v.repo!==undefined),
    'Specify one GitHub PR URL, OWNER/REPO#123 or PR-123 with --repo OWNER/REPO.')
  let repo=full?.[1]??v.repo
  if(repo===undefined){
    const remote=yield* capture('git',['remote','get-url','origin']).pipe(Effect.orElseSucceed(()=>''))
    repo=/^(?:https:\/\/github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(remote.trim())?.[1]
  }
  yield* required(repo&&repoPattern.test(repo)&&!/^\.{1,2}$/.test(repo.split('/')[1]),'Set --repo OWNER/REPO for your GitHub repository.')
  const goal=yield* S.decodeUnknownEffect(goalSchema)(v.until??'change').pipe(Effect.mapError(()=>Error('Unknown --until goal.')))
  yield* required(!(v.follow&&v.until!==undefined),'Choose --until or --follow.')
  return {target:{repo:repo!,number},goal,follow:!!v.follow,json:!!v.json,poll:!!v.poll,
    timeout:yield* duration(v.timeout??'30m',1,86400),interval:yield* duration(v.interval??'30s',10,3600)}
})
export type Options=Effect.Success<ReturnType<typeof parseWatch>>

const changes=(before:Snapshot|undefined,after:Snapshot)=>before?
  (['head','state','draft','conflict','review','ci'] as const).filter(key=>JSON.stringify(before[key])!==JSON.stringify(after[key])):[]
export const watchPull=Effect.fn('watch.pull')(function*(api:GitHub,options:Options,notice:Notice,write:Notice){
  const {target,goal,follow}=options
  const owner=yield* identify(api,target)
  let previous:Snapshot|undefined
  const observe=Effect.fn('watch.observe')(function*(source:'initial'|'stream'|'poll'){
    const current=yield* snapshot(api,target,owner,goal)
    const {head,state,draft,conflict,review,ci}=current
    const before:Snapshot|undefined=previous
    yield* required(!before||before.id===current.id&&before.repo===current.repo,'GitHub repository or pull request identity changed.')
    const fields=changes(before,current)
    const known=new Set(before?.review.map(r=>r.id))
    const added=before?review.filter(r=>!known.has(r.id)):[]
    const approval=added.find(r=>r.state==='APPROVED'&&r.commit===head)
    const decision=api.engine.githubWatch(goal,{changed:fields.length>0,settled:!!ci?.rows.length&&!ci.pending,
      failed:ci?.result==='failed'||ci?.result==='canceled',review:!!added.length,approval:!!approval,
      merged:state==='merged',closed:state!=='open'})
    previous=current
    if(follow?(!before||fields.length):decision){
      const last=(goal==='approval'?approval:undefined)??review.at(-1)
      const row={...target,head,state,draft,conflict,source,goal,changed:fields,
        checks:ci?{result:ci.result,count:ci.rows.length,pending:ci.pending}:null,
        review:last?{id:last.id,state:last.state,commit:last.commit}:null,
        exitCode:follow?null:decision===1?0:decision}
      yield* write(options.json?JSON.stringify(row):
        target.repo+'#'+target.number+' '+state+' '+head.slice(0,10)+(draft?' draft':'')+(conflict?' conflict':'')+
        (ci?' · checks '+ci.result+' ('+ci.pending+' pending of '+ci.rows.length+')':'')+
        (last?' · review '+last.state:'')+(fields.length?' · changed '+fields.join(', '):''))
    }
    return follow?0:decision
  })
  const initial=yield* observe('initial')
  if(initial)return initial
  if(!options.poll){
    const result=yield* listen(api,target,observe,notice,options.interval)
    if(result!=='poll')return result
    yield* notice('GitHub Event Streams unavailable. Falling back to REST.')
  }
  yield* notice('Polling GitHub every '+options.interval/1000+'s.')
  if(!options.poll){
    const caughtUp=yield* observe('poll')
    if(caughtUp)return caughtUp
  }
  for(;;){
    yield* Effect.sleep(options.interval)
    const done=yield* observe('poll')
    if(done)return done
  }
})

export const watchCli=Effect.fn('watch.cli')(function*(args:string[],wasm:URL){
  if(args.includes('--help')||args.includes('-h'))return yield* Console.log(help)
  const options=yield* parseWatch(args)
  const run=Effect.gen(function*(){
    const token=Redacted.make((process.env.GH_TOKEN||process.env.GITHUB_TOKEN||
      (yield* capture('gh',['auth','token','--hostname','github.com']).pipe(Effect.orElseSucceed(()=>'')))).trim())
    yield* required(Redacted.value(token),'Sign in with gh auth login or provide GH_TOKEN for your personal account.')
    const bytes=yield* io(signal=>readFile(wasm,{signal}))
    const engine=yield* attempt(()=>createEngine(new WebAssembly.Module(bytes)))
    const result=yield* watchPull(githubClient(token,engine),options,s=>Console.error(s),s=>Console.log(s))
    return result===1?0:result
  })
  const code=yield* run.pipe(Effect.timeoutOrElse({duration:options.timeout,
    orElse:()=>Console.error('Watch timed out.').pipe(Effect.as(8))}))
  process.exitCode=code
})
