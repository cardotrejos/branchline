import * as Effect from 'effect/Effect'
import * as Queue from 'effect/Queue'
import {useEffect,useState} from 'react'
import {start} from './runtime'

// One reader and a single pending bit per tab. The socket is only a hint.
// Rejoining after a visibility change or disconnect closes missed-event gaps.
export function useLive(enabled:boolean,read:()=>Effect.Effect<unknown>,signedOut:()=>void){
  const [online,setOnline]=useState(false)
  useEffect(()=>{
    if(!enabled){setOnline(false);return}
    return start(Effect.scoped(Effect.gen(function*(){
      const pending=yield* Queue.bounded<void>(1)
      const signal=()=>{if(!document.hidden)Queue.offerUnsafe(pending,undefined)}
      yield* Effect.acquireRelease(Effect.sync(()=>{
        document.addEventListener('visibilitychange',signal)
        window.addEventListener('pageshow',signal)
        window.addEventListener('online',signal)
      }),()=>Effect.sync(()=>{
        document.removeEventListener('visibilitychange',signal)
        window.removeEventListener('pageshow',signal)
        window.removeEventListener('online',signal)
      }))
      yield* Effect.forkScoped(Effect.forever(Queue.take(pending).pipe(Effect.andThen(Effect.suspend(read)))))
      let failures=0
      for(;;){
        const code=yield* Effect.callback<number>(resume=>{
          let socket:WebSocket
          try{
            socket=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/api/events')
          }catch{resume(Effect.succeed(1006));return}
          socket.onopen=()=>{failures=0;setOnline(true);signal()}
          socket.onmessage=event=>{if(event.data==='changed')signal()}
          socket.onclose=event=>resume(Effect.succeed(event.code))
          return Effect.sync(()=>{
            socket.onopen=socket.onmessage=socket.onclose=null
            socket.close(1000)
          })
        })
        setOnline(false)
        if(code===4001){signedOut();return}
        signal()
        yield* Effect.sleep(Math.min(30_000,1000*2**Math.min(5,failures++)))
      }
    })))
  },[enabled,read,signedOut])
  return online
}
