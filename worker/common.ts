import * as Effect from 'effect/Effect'
import * as Data from 'effect/Data'
import {DurableObject} from 'cloudflare:workers'
import {base64url} from 'jose'
import type {Studio} from './index'

export interface Env {
  ASSETS:Fetcher
  STUDIO: DurableObjectNamespace<Studio>
  CF_VERSION_METADATA: WorkerVersionMetadata
  REPOS?: Artifacts
  BRANCHLINE_INSTALL?: 'button-v1'|'cli-v1'
  BRANCHLINE_OWNER_CODE?: string
  BRANCHLINE_VAULT_SECRET?: string
  OWNER_KEY?: string
  GITHUB_VAULT_KEY?: string
  GITHUB_VAULT_ID?: string
  GITHUB_TEST_ORIGIN?: string
  BRANCHLINE_BUNDLE_SHA256?: string
  BRANCHLINE_RELEASE?: string
  DEV_ONLY?: string
}

export class Problem extends Data.TaggedError('Problem')<{status:number;message:string}> {
  constructor(status:number,message:string){super({status,message})}
}
// Cloudflare RPC, WebAuthn and Web Crypto expose Promise APIs. Leave the
// synchronous SQLite transaction callbacks atomic and suspend I/O at this edge.
export const rpc=<A>(invoke:()=>PromiseLike<A>)=>Effect.tryPromise({
  try:invoke,catch:error=>error instanceof Error?error:Error('Cloudflare operation failed.',{cause:error})
})
export const openRepo=(artifacts:Artifacts,name:string)=>Effect.acquireRelease(
  rpc(()=>artifacts.get(name)),repository=>Effect.sync(()=>repository[Symbol.dispose]()))
export function check(test:unknown,status:number,message:string): asserts test {
  if(!test) throw new Problem(status,message)
}
export function json(data:unknown,status=200,headers:Record<string,string>={}) {
  return Response.json(data,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',...headers}})
}
export function random() {
  return base64url.encode(crypto.getRandomValues(new Uint8Array(32)))
}
export const digest=Effect.fn('studio.digest')(function*(input:string){
  const bytes=yield* rpc(()=>crypto.subtle.digest('SHA-256',new TextEncoder().encode(input)))
  return base64url.encode(new Uint8Array(bytes))
})
export function isLoopback(url:URL){
  return url.protocol==='http:' && (url.hostname==='localhost'||url.hostname==='127.0.0.1'||url.hostname==='[::1]')
}

export abstract class SqlStore extends DurableObject<Env> {
  // An eviction intentionally forces the next client to fetch a fresh view.
  protected revision=crypto.randomUUID()
  protected contentRevision=this.revision
  protected rows<T extends Record<string,SqlStorageValue>>(query:string,...args:SqlStorageValue[]):T[]{
    return this.ctx.storage.sql.exec<T>(query,...args).toArray()
  }
  protected get<T>(key:string,or:T):T{
    const rows=this.rows<{value:string}>('SELECT value FROM workspace WHERE name=?',key)
    if(!rows.length)return or
    if(rows[0].value!=='')return JSON.parse(rows[0].value)
    const parts=this.rows<{value:string}>('SELECT value FROM workspace WHERE name GLOB ? ORDER BY name',key+'/*')
    return JSON.parse(parts.map(p=>JSON.parse(p.value) as string).join(''))
  }
  protected set(key:string,value:unknown){
    // All keys are internal constants. Callers update growing collections in a
    // synchronous transaction. Keep each piece well below SQLite's row limit.
    const write=(name:string,text:string)=>this.rows('INSERT OR REPLACE INTO workspace(name,value) VALUES(?,?)',name,text)
    const serialized=JSON.stringify(value)
    const size=180000
    if(Array.isArray(value))this.rows('DELETE FROM workspace WHERE name GLOB ?',key+'/*')
    if(Array.isArray(value)&&serialized.length>size){
      write(key,'')
      for(let i=0;i<serialized.length;i+=size){
        write(key+'/'+String(i).padStart(10,'0'),JSON.stringify(serialized.slice(i,i+size)))
      }
    }else write(key,serialized)
    this.revision=crypto.randomUUID()
    // The projection checks the imported snapshot by identity. Only native
    // collections can change independently of that source.
    if(!key.startsWith('snapshot-')&&!['parts','refresh','syncRequested','syncError','pins','publication'].includes(key))
      this.contentRevision=this.revision
  }
}
