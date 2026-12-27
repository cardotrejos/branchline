import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import {once} from 'node:events'
import {launchForm} from './launch.ts'
import {admin,verifyPrivacy} from './owner.ts'
import {capture,io,required} from './runtime.ts'

export const openWorkspace=Effect.fn('owner.openWorkspace')(function*(origin:string,printCode:boolean){
  yield* required(!printCode||process.stdout.isTTY,'Sign-in codes can be printed only in an interactive terminal.')
  yield* verifyPrivacy(origin)
  const {code}=yield* admin<{code:string}>(origin,'/admin/ticket')
  if(printCode)return yield* Console.log('One-time code for '+origin+' · expires in two minutes\n'+code)
  yield* Effect.acquireUseRelease(launchForm(origin,code),({link,server})=>Effect.gen(function*(){
    yield* Console.log('Opening your private workspace in the default browser.')
    yield* Effect.all([
      io(signal=>once(server,'close',{signal})),
      capture(process.platform==='darwin'?'open':'xdg-open',[link])
    ],{concurrency:2,discard:true}).pipe(Effect.timeout('115 seconds'),Effect.mapError(()=>Error('Use --open --code in an interactive terminal.')))
  }),({server})=>Effect.sync(()=>{server.close();server.closeAllConnections()}))
})
