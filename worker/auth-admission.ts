import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'

export type SignInMethod='passkey'|'github'
export type AdmissionRows=(statement:string,...values:readonly (string|number)[])=>readonly Record<string,unknown>[]
export class AdmissionDenied extends Data.TaggedError('AdmissionDenied')<{message:string}>{}

function network(value:string|null){
  if(!value)return 'unknown'
  if(/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)){
    const parts=value.split('.').map(Number)
    return parts.every(n=>n<=255)?parts.join('.'):'unknown'
  }
  try{
    const host=new URL('http://['+value+']/').hostname.slice(1,-1)
    const [first,last]=host.split('::')
    const left=first?first.split(':'):[],right=last?last.split(':'):[]
    const parts=last===undefined?left:[...left,...Array<string>(8-left.length-right.length).fill('0'),...right]
    return parts.slice(0,3).map(n=>parseInt(n,16).toString(16)).join(':')+'/48'
  }catch{return 'unknown'}
}

// The public Worker receives this header from Cloudflare. Browser cookies and
// forwarded headers do not establish a new requester. One subscriber can hold a
// whole IPv6 /48, so its addresses and subnets share one network budget. The key
// is never an authentication credential.
export const requesterKey=Effect.fn('auth.requester')(function*(request:Request){
  const input=new URL(request.url).origin+'/'+network(request.headers.get('CF-Connecting-IP'))
  const hash=yield* Effect.tryPromise({
    try:()=>crypto.subtle.digest('SHA-256',new TextEncoder().encode(input)),
    catch:error=>error instanceof Error?error:Error('Could not identify the sign-in request.')
  })
  return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')
})

// The caller owns the synchronous storage transaction and response adapter.
export function admitAnonymous(rows:AdmissionRows,method:SignInMethod,requester:string,id:string,kind:string,now:number){
  const limit=method==='passkey'?100:128,ttl=method==='passkey'?120_000:600_000
  const prefix='start:'+method+':'
  const denied=()=>new AdmissionDenied({message:'Please wait before starting another sign-in.'})
  rows('DELETE FROM tokens WHERE expires<=?',now)
  const budget=rows('SELECT COUNT(*) AS n,SUM(kind=?) AS requester FROM tokens WHERE kind GLOB ?',prefix+requester,prefix+'*')[0]
  const own=Number(budget.requester)
  if(own>=24)throw denied()
  // A full table must not lock out a newcomer. Replace the oldest attempt of the
  // busiest network, unless this requester is already as busy as any other.
  if(Number(budget.n)>=limit){
    const busiest=rows('SELECT kind,COUNT(*) AS n FROM tokens WHERE kind GLOB ? GROUP BY kind ORDER BY n DESC,MIN(rowid) LIMIT 1',prefix+'*')[0]
    if(Number(busiest.n)<=own)throw denied()
    const oldest=String(rows('SELECT id FROM tokens WHERE kind=? ORDER BY rowid LIMIT 1',String(busiest.kind))[0].id)
    rows('DELETE FROM tokens WHERE id IN (?,?)',oldest,oldest.slice('start:'.length))
  }
  // Challenges issued before this budget existed have no issuance row to replace.
  const pending=rows('SELECT COUNT(*) AS n FROM tokens WHERE kind GLOB ?',method==='passkey'?'authentication':'login:*')[0]
  if(Number(pending.n)>=limit)throw denied()
  // Finishing, canceling or burning a challenge never refunds its issuance.
  // The global budget bounds these rows even after pending tokens are used.
  rows('INSERT INTO tokens VALUES(?,?,?)','start:'+id,prefix+requester,now+ttl)
  rows('INSERT INTO tokens VALUES(?,?,?)',id,kind,now+ttl)
}
