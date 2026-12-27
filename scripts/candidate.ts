import {createHash} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {branchRef,gitSha,sha256} from '../shared/pipeline.ts'
import type {Engine} from '../shared/engine.ts'
import {attempt,io,required} from './runtime.ts'
import {flag} from './profile.ts'

const git=promisify(execFile)
const ref=S.Struct({name:branchRef,sha:gitSha})
const snapshot=S.Struct({version:S.Literal(1),generation:sha256,policy:sha256,base:ref,heads:S.Array(ref).check(S.isMaxLength(12))})
type Snapshot=typeof snapshot.Type
const preview=S.Struct({...snapshot.fields,advisory:S.Literal(true),changesRefs:S.Literal(false),deployment:S.Literal('disabled'),
  previous:S.NullOr(snapshot),outcome:S.Literals(['invalid','stale','conflict','contained','clean']),
  candidate:S.NullOr(gitSha),tree:S.NullOr(gitSha),excluded:S.Array(branchRef),changes:S.Array(branchRef),
  requiresChecks:S.Boolean,steps:S.Array(S.Struct({name:branchRef,sha:gitSha,onto:gitSha,
    state:S.Literals(['contained','combined','conflict','blocked']),commit:S.NullOr(gitSha),paths:S.Array(S.String)}))})
type Part=typeof preview.Type.steps[number]
type Options={cwd:string;base:string;names:string[];exclude?:string[];policy:string;expect?:string;previous?:Snapshot}
const digest=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex')

// All new Git objects go into an empty disposable object database. Use only
// the source object directory as an alternate. Do not inherit remotes, merge
// drivers, credential helpers, ref replacements or worktree environment.
const env={PATH:process.env.PATH,LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
  GIT_ATTR_NOSYSTEM:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',
  GIT_AUTHOR_NAME:'Branchline preview',GIT_COMMITTER_NAME:'Branchline preview',GIT_AUTHOR_EMAIL:'preview@branchline.invalid',
  GIT_COMMITTER_EMAIL:'preview@branchline.invalid',GIT_AUTHOR_DATE:'2000-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2000-01-01T00:00:00Z'}
const invoke=(cwd:string,objects?:string)=>(...args:string[])=>
  io(signal=>git('git',['-c','protocol.allow=never','-c','core.hooksPath=/dev/null',...args],{
    signal,cwd,timeout:20_000,encoding:'utf8',maxBuffer:512*1024,
    env:{...env,...(objects?{GIT_ALTERNATE_OBJECT_DIRECTORIES:objects}:{})}
  })).pipe(Effect.map(r=>({ok:true,text:r.stdout})),Effect.catch(e=>{
    const failure=e as Error&{code?:number;stdout?:string}
    if((args[0]==='merge-tree'||args[0]==='merge-base')&&failure.code===1&&typeof failure.stdout==='string')
      return Effect.succeed({ok:false,text:failure.stdout})
    return Effect.fail(Error('Could not run Git '+args[0]+'. Use local branches, complete history and a Git installation with merge-tree --write-tree.'))
  }))

export const buildCandidate=Effect.fn('ci.candidate')(function*(engine:Engine,opts:Options){
  const {cwd,base,names,exclude=[],policy,previous}=opts
  const all=[base,...names]
  yield* required(names.length>0&&names.length<=12&&new Set(all).size===all.length&&all.every(n=>S.is(branchRef)(n))&&
    exclude.every(n=>names.includes(n))&&new Set(exclude).size===exclude.length&&exclude.length<names.length,
    'Choose one base and 1–12 distinct local branches. At least one candidate must remain.')
  yield* required(S.is(sha256)(policy)&&(!opts.expect||S.is(sha256)(opts.expect)),'Expected a full generation digest.')
  const source=invoke(cwd)
  const selected=[base,...names.filter(n=>!exclude.includes(n))]
  const pins=()=>Effect.forEach(selected,name=>Effect.gen(function*(){
    const raw=yield* source('rev-parse','--verify','--end-of-options','refs/heads/'+name+'^{commit}')
    return {name,sha:yield* S.decodeUnknownEffect(gitSha)(raw.text.trim())}
  }),{concurrency:4})
  const [first,...heads]=yield* pins()
  const generation=digest(JSON.stringify(['native-v1',policy,first,heads]))
  const objects=(yield* source('rev-parse','--path-format=absolute','--git-path','objects')).text.trimEnd()
  yield* required(objects.startsWith('/')&&!objects.includes(':')&&!objects.includes('\n'),'Select a local POSIX object store.')
  const folder=yield* Effect.acquireRelease(io(()=>mkdtemp(join(tmpdir(),'branchline-candidate-'))),
    dir=>io(()=>rm(dir,{force:true,recursive:true})).pipe(Effect.orDie))
  yield* invoke(folder)('init','--bare','--quiet','--template=','--initial-branch=main')
  const scratch=invoke(folder,objects)
  let tip=first.sha,conflict=false
  const steps:Part[]=[]
  for(const head of heads){
    const part={...head,onto:tip,paths:[],commit:null}
    if(conflict){steps.push({...part,state:'blocked'});continue}
    if((yield* scratch('merge-base','--is-ancestor',head.sha,tip)).ok){
      steps.push({...part,state:'contained',commit:tip})
      continue
    }
    const result=yield* scratch('merge-tree','--write-tree','--name-only','-z','--no-messages',tip,head.sha)
    const [raw,...paths]=result.text.split('\0')
    const tree=yield* S.decodeUnknownEffect(gitSha)(raw.trim())
    if(!result.ok){
      conflict=true
      steps.push({...part,state:'conflict',paths:paths.filter(Boolean).slice(0,100)})
      continue
    }
    const made=yield* scratch('commit-tree',tree,'-p',tip,'-p',head.sha,'-m','Branchline preview '+policy)
    tip=yield* S.decodeUnknownEffect(gitSha)(made.text.trim())
    steps.push({...part,state:'combined',commit:tip})
  }
  const tree=(yield* scratch('rev-parse','--verify',tip+'^{tree}')).text.trim()
  const after=yield* pins().pipe(Effect.orElseSucceed(()=>[]))
  const stable=JSON.stringify([first,...heads])===JSON.stringify(after)
  const current=stable&&(!opts.expect||opts.expect===generation)
  const outcome=engine.candidate(heads.length,{pinned:true,current,conflict,contained:tip===first.sha})
  const before=previous?[previous.base,...previous.heads]:[]
  const changed=previous?[...new Set([...before,...[first,...heads]].map(r=>r.name))].filter(name=>
    before.find(r=>r.name===name)?.sha!==[first,...heads].find(r=>r.name===name)?.sha):[]
  const ok=outcome==='clean'||outcome==='contained'
  return yield* S.decodeUnknownEffect(preview)({version:1,generation,policy,base:first,heads,
    previous:previous??null,steps,changes:changed,excluded:exclude,outcome,advisory:true,changesRefs:false,
    candidate:ok?tip:null,tree:ok?tree:null,requiresChecks:outcome!=='contained',deployment:'disabled'})
},task=>task.pipe(Effect.timeout('90 seconds'),Effect.scoped))

export const showCandidate=Effect.fn('ci.showCandidate')(function*(engine:Engine,wasm:Uint8Array,args:string[],json:boolean){
  const file=flag(args,'previous')
  const prior=file?yield* Effect.gen(function*(){
    const info=yield* io(()=>stat(file))
    yield* required(info.isFile()&&info.size<=256*1024,'Use a saved candidate JSON report.')
    const raw=yield* io(()=>readFile(file,'utf8'))
    return yield* S.decodeUnknownEffect(snapshot)(yield* attempt(()=>JSON.parse(raw))).pipe(
      Effect.mapError(()=>Error('The previous file is not a Branchline candidate report.')))
  }):undefined
  const result=yield* buildCandidate(engine,{cwd:process.cwd(),base:flag(args,'base')??'main',
    names:args.slice(1).filter(a=>!a.startsWith('--')),policy:digest(wasm),previous:prior,
    expect:flag(args,'expect'),exclude:args.filter(a=>a.startsWith('--exclude=')).map(a=>a.slice(10))})
  if(json)yield* Console.log(JSON.stringify(result))
  else{
    yield* Console.log('Advisory · '+result.outcome+' · '+result.base.name+' '+result.base.sha.slice(0,12))
    yield* Console.table(result.steps.map(s=>({branch:s.name,head:s.sha.slice(0,12),state:s.state,
      conflict:s.paths.map(p=>JSON.stringify(p)).join(', ')})))
    if(result.changes.length)yield* Console.log('Changed refs',result.changes.join(', '))
    yield* Console.log('Generation',result.generation)
    yield* Console.log(result.candidate?'Combined commit '+result.candidate:'Recompute after resolving conflicts or moved refs.',
      'No branches changed. Deployment disabled.')
  }
  if(!result.candidate)process.exitCode=result.outcome==='stale'?2:1
})
