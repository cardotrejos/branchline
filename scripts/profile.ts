import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import * as S from 'effect/Schema'
import {strict,type Run} from '../shared/model.ts'
import {profileOf,profiles,reproduce,traceFor,budgetFor,compareProfiles,type Profile} from '../shared/profile.ts'
import {selfId} from '../shared/pipeline.ts'
import {elapsed} from '../shared/timing.ts'
import {admin,destination} from './owner.ts'
import {required} from './runtime.ts'

export const flag=(argv:string[],name:string)=>argv.find(arg=>arg.startsWith('--'+name+'='))?.slice(name.length+3)
const machine=(value:unknown)=>Console.log(JSON.stringify(value))
const time=(ms:number|null)=>ms===null?'—':elapsed(ms)
export const cloudProfiles=Effect.fn('ci.cloudProfiles')(function*(origin:string,projectId:string,sha?:string,branch?:string){
  const raw=yield* admin<unknown>(origin,'/admin/profiles',{projectId,limit:200,sha,branch})
  return yield* S.decodeUnknownEffect(profiles,strict)(raw).pipe(
    Effect.map(rows=>rows.filter(r=>r.execution==='cloudflare')),
    Effect.mapError(()=>Error('Studio returned an incompatible profile.')))
})
export const resolveProfile=Effect.fn('ci.resolve')(function*(rows:readonly Profile[],ref?:string){
  const matches=rows.filter(p=>!ref||p.id===ref||'#'+p.number===ref||
    '#'+p.number+'.'+p.attempt===ref||ref.endsWith(p.link)||(/^[0-9a-f]{7,40}$/.test(ref)&&p.sha.startsWith(ref)))
  if(!matches.length)return yield* Effect.fail(Error('No retained attempt found. Check the project or use list --cloud.'))
  if(ref&&matches.length>1)return yield* Effect.fail(Error('Several attempts match. Use the full run ID or "#number.attempt".'))
  return matches[0]
})

export const readProfile=Effect.fn('ci.profile')(function*(argv:string[],local:Run[]){
  const args=argv.slice(1)
  const cloud=args.includes('--cloud')
  const origin=cloud?yield* destination():undefined
  const project=flag(args,'project')??selfId
  const rows=origin?yield* cloudProfiles(origin,project):local.filter(r=>r.projectId===project).map(profileOf)
  const refs=args.filter(s=>!s.startsWith('--'))
  const format=flag(args,'format')??(args.includes('--json')?'json':'text')
  yield* required(['text','json','otlp'].includes(format),'Use --format=text, json or otlp.')
  if(argv[0]==='list'){
    const list=rows.map(({id,number,attempt,sha,state,startedAt,wallMs})=>({id,number,attempt,sha,state,startedAt,wallMs}))
    return yield* (format==='json'?machine(list):Console.table(list))
  }
  const key=flag(args,'step')
  const budget=flag(args,'budget')
  if(budget!==undefined){
    const sample=refs.length?yield* Effect.forEach(refs,ref=>resolveProfile(rows,ref)):rows.slice(0,5)
    yield* required(/^\d{1,9}$/.test(budget)&&new Set(sample.map(s=>s.id)).size===sample.length&&format!=='otlp',
      'Use distinct runs and --budget=<milliseconds>.')
    const result=budgetFor(sample,key??'total',Number(budget))
    yield* (format==='json'?machine(result):Console.table([result]))
    if(result.result!=='within')process.exitCode=result.result==='unknown'?2:1
    return
  }
  yield* required(refs.length<=2,'Provide one run, two runs to compare or --budget=<ms>.')
  const selected=yield* resolveProfile(rows,refs[0])
  if(refs.length===2){
    yield* required(format!=='otlp','Export traces one at a time.')
    const compared=compareProfiles(selected,yield* resolveProfile(rows,refs[1]))
    const steps=compared.steps.filter(s=>!key||s.id===key||s.id.startsWith(key+'.'))
    yield* required(steps.length,'Unknown step. Use the stable ID shown in the profile.')
    if(format==='json')return yield* machine({...compared,steps})
    yield* Console.log('Wall time change',compared.wallDeltaMs===null?'unknown':compared.wallDeltaMs+' ms')
    if(compared.warnings.length)yield* Console.log(compared.warnings.join(' · '))
    return yield* Console.table(steps)
  }
  const spans=selected.spans.filter(s=>!key||s.id===key||s.id.startsWith(key+'.'))
  if(key)yield* required(spans.length,'Unknown step. Use the stable ID shown in the profile.')
  const profile={...selected,link:(origin??'')+selected.link,spans}
  if(format==='otlp'){
    const trace=traceFor(profile)
    if(!trace)return yield* Effect.fail(Error('Wait for a finished attempt before exporting a trace.'))
    return yield* machine(trace)
  }
  if(format==='json')return yield* machine(profile)
  yield* Console.log('#'+profile.number+'.'+profile.attempt,profile.state,profile.id,profile.sha.slice(0,12))
  yield* Console.log('Elapsed',time(profile.wallMs),'· Overlap',time(profile.overlapMs),
    '· Unassigned',time(profile.unassignedMs),'· Queued',time(profile.queueMs))
  if(profile.criticalPath.length)yield* Console.log('Measured path',profile.criticalPath.join(' → '))
  yield* Console.table(spans.map(s=>({id:s.id,result:s.state,reason:s.reason,
    start:time(s.startMs),time:time(s.elapsedMs),wait:time(s.waitMs),producer:s.producer===profile.id?'this run':s.producer??'—'})))
  if(profile.trial){
    const t=profile.trial
    yield* Console.log('Paired preview · '+t.tests+' matching browser cases · baseline first')
    yield* Console.table([{mode:'baseline',...t.baseline},{mode:'balanced',...t.balanced}])
  }
  if(profile.reproduction){
    yield* Console.log(profile.reproduction.kind,'· Reproduce at '+profile.sha.slice(0,12))
    yield* Console.log(reproduce(profile.reproduction))
    if(profile.reproduction.stopped.length)yield* Console.log('Skipped',profile.reproduction.stopped.join(', '))
  }
  yield* Console.log(profile.next,origin?profile.link:'')
})
