import * as Effect from 'effect/Effect'
import {workerTask} from '../worker/runtime.ts'
import {servingStudio} from '../worker/live-version.ts'
import {probe} from '../worker/private-access.ts'

// Test-only entry point. The deployed controller has no HTTP handler.
export default {
  fetch(request:Request){
    if(new URL(request.url).pathname==='/serving')return workerTask(servingStudio('account','fixture',
      {id:'cloud-11111111-1111-1111-1111-111111111111',sha:'b'.repeat(40)},'d'.repeat(64)).pipe(
        Effect.match({onSuccess:version=>new Response(version),onFailure:()=>new Response('waiting',{status:409})})))
    return workerTask(probe('https://studio.test',new URL(request.url).pathname.slice(1)).pipe(
      Effect.match({onSuccess:()=>new Response('ok'),onFailure:error=>new Response(error.message,{status:400})})))
  }
}
