import * as Effect from 'effect/Effect'
import * as Clock from 'effect/Clock'
import * as S from 'effect/Schema'
import * as Option from 'effect/Option'
import {io,required} from './runtime.ts'
import {GitHubError,type GitHub,type Target} from './watch-api.ts'

const events=['check_suite.status.changed','head.changed','merge_conflict','review.submitted','state.changed']
  .map(name=>'com.github.pull_request.'+name+'.v1')
const subscription=S.Struct({events_url:S.String,resource_url:S.String})
const envelope=S.Struct({type:S.optional(S.String),outcome:S.optional(S.String),data:S.optional(S.Struct({outcome:S.optional(S.String)}))})
const decode=S.decodeUnknownOption(S.fromJsonString(envelope))
type Wake='refresh'|'reconnect'|'expired'
export type Notice=(message:string)=>Effect.Effect<void>
export type Refresh=(source:'stream'|'poll')=>Effect.Effect<number,Error>

// Only GitHub's fixed API origin receives credentials. An SSE message is an
// invalidation, never a URL to dereference or a conclusion to trust.
export function frames(){
  let buffer=''
  const decoder=new TextDecoder()
  return (chunk:Uint8Array):Wake|undefined=>{
    buffer+=decoder.decode(chunk,{stream:true})
    if(buffer.length>256*1024)return 'reconnect'
    const blocks=buffer.split(/\r?\n\r?\n/)
    buffer=blocks.pop()!
    let refresh=false
    for(const block of blocks){
      const lines=block.split(/\r?\n/)
      const event=lines.find(l=>l.startsWith('event:'))?.slice(6).trim()
      const data=lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n')
      if(!data)continue
      const decoded=decode(data)
      if(Option.isNone(decoded))return 'reconnect'
      const value=decoded.value
      if((event??value.type)==='github.stream.end')
        return (value.data?.outcome??value.outcome)==='subscription_ended'?'expired':'reconnect'
      if(events.includes(event??value.type??''))refresh=true
    }
    return refresh?'refresh':undefined
  }
}

const classify=(e:Error):Effect.Effect<GitHubError|'poll',Error>=>{
  if(!(e instanceof GitHubError)||e.status===401)return Effect.fail(e)
  if(!e.delay&&[403,404,422].includes(e.status))return Effect.succeed('poll' as const)
  if(e.delay||!e.status||e.status>=500)return Effect.succeed(e)
  return Effect.fail(e)
}
const connect=Effect.fn('watch.connect')(function*(api:GitHub,path:string,refresh:Refresh,notice:Notice){
  const res=yield* api.open(path+'/events').pipe(Effect.catch(classify))
  if(res==='poll'||res instanceof GitHubError)return res
  if(!res.body||res.headers.get('content-type')?.split(';')[0].trim()!=='text/event-stream'){
    if(res.body)yield* io(()=>res.body!.cancel()).pipe(Effect.ignore)
    return 'poll' as const
  }
  const reader=yield* Effect.acquireRelease(Effect.sync(()=>res.body!.getReader()),
    reader=>io(()=>reader.cancel()).pipe(Effect.ignore))
  const parse=frames()
  yield* notice('GitHub Event Streams connected.')
  // Also read after every attachment. GitHub does not replay the gap.
  const attached=yield* refresh('stream')
  if(attached)return attached
  let last=yield* Clock.currentTimeMillis
  for(;;){
    const chunk=yield* io(()=>reader.read()).pipe(Effect.timeout('40 seconds'),Effect.orElseSucceed(()=>null))
    if(!chunk||chunk.done)return 'reconnect' as const
    const wake=parse(chunk.value)
    if(wake==='reconnect'||wake==='expired')return wake
    const now=yield* Clock.currentTimeMillis
    // Legacy commit statuses have no stream event. Heartbeats drive this check.
    if(wake==='refresh'||now-last>=120_000){
      const done=yield* refresh('stream')
      if(done)return done
      last=now
    }
  }
})

const subscribe=Effect.fn('watch.subscribe')(function*(api:GitHub,target:Target){
  const resource_url='https://github.com/'+target.repo+'/pull/'+target.number
  const {value,status}=yield* api.read('/event-subscriptions',subscription,{resource_url,event_types:events})
  const match=/^https:\/\/api\.github\.com(\/event-subscriptions\/[A-Za-z0-9_-]+)\/events$/.exec(value.events_url)
  yield* required(match&&[200,201].includes(status)&&value.resource_url.toLowerCase()===resource_url.toLowerCase(),
    'GitHub returned a different subscription target.')
  return {path:match![1],owned:status===201}
})

export const listen=Effect.fn('watch.listen')(function*(api:GitHub,target:Target,refresh:Refresh,notice:Notice,interval:number){
  let failures=0
  const pause=Effect.fn('watch.reconnect')(function*(problem?:GitHubError){
    const seconds=api.engine.githubRetry(failures++,problem?.delay)
    if(!seconds||(!problem?.delay&&seconds*1000>interval))return false
    yield* notice('Stream interrupted. Rechecking the pull request after backoff.')
    yield* Effect.sleep(1000*seconds+Math.floor(Math.random()*250))
    return true
  })
  const session=Effect.gen(function*(){
    const sub=yield* Effect.acquireRelease(subscribe(api,target).pipe(Effect.catch(classify)),
      item=>item!=='poll'&&!(item instanceof GitHubError)&&item.owned?
        api.remove(item.path).pipe(Effect.timeout('4 seconds'),
          Effect.catch(()=>notice('Subscription cleanup was not confirmed. GitHub expires it automatically.'))):Effect.void,
      {interruptible:true})
    if(sub==='poll'||sub instanceof GitHubError)return sub
    for(;;){
      const result=yield* Effect.scoped(connect(api,sub.path,refresh,notice))
      if(typeof result==='number'||result==='poll'||result==='expired')return result
      if(!(yield* pause(result instanceof GitHubError?result:undefined)))return 'poll' as const
    }
  })
  for(;;){
    const result=yield* Effect.scoped(session)
    if(typeof result==='number'||result==='poll')return result
    if(!(yield* pause(result instanceof GitHubError?result:undefined)))return 'poll' as const
    const done=yield* refresh('poll')
    if(done)return done
  }
})
