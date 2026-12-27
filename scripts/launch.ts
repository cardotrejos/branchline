import * as Effect from 'effect/Effect'
import {io} from './runtime.ts'
import {createServer} from 'node:http'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'

export const launchForm=Effect.fn('owner.launchForm')(function*(origin:string,code:string){
  const path='/'+randomUUID()
  let used=false
  const server=createServer((req,res)=>{
    if(used||req.method!=='GET'||req.url!==path||req.headers.host!=='127.0.0.1:'+port){
      res.writeHead(404);res.end();return
    }
    used=true
    const nonce=randomUUID()
    // Chrome may have preconnected another socket. Close it after the one
    // response has flushed so the optional sign-in command can exit.
    res.once('finish',stop)
    res.writeHead(200,{'connection':'close','content-type':'text/html;charset=utf-8','cache-control':'no-store','referrer-policy':'origin',
      'content-security-policy':"default-src 'none'; frame-ancestors 'none'; form-action "+origin+"; script-src 'nonce-"+nonce+"'"})
    res.end('<!doctype html><title>Opening Branchline</title><form method="POST" action="'+origin+'/auth/launch"><input type="hidden" name="code" value="'+code+'"><button>Open Branchline</button></form><script nonce="'+nonce+'">document.forms[0].submit()</script>')
  })
  let port=0
  function stop(){
    server.close()
    server.closeAllConnections()
  }

  server.listen(0,'127.0.0.1')
  yield* io(signal=>once(server,'listening',{signal})).pipe(Effect.onError(()=>Effect.sync(stop)))
  const address=server.address()
  if(!address||typeof address==='string')return yield* Effect.fail(Error('Sign-in service unavailable.'))
  port=address.port
  const link='http://127.0.0.1:'+port+path
  return {link,server}
})
