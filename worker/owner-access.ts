import * as Duration from 'effect/Duration'
import type {AdmissionRows} from './auth-admission'
import type {PasskeyAccess} from '../shared/connection'

// Changing passkeys outlives the session that did it. Require a sign-in or a
// repeated owner check within this window, not just possession of a cookie.
export const verificationWindow=Duration.toMillis('10 minutes')
const marker=(session:string)=>'verified:'+session
const iso=(at:number)=>new Date(at).toISOString()

// Every function is synchronous. The Durable Object cannot interleave another
// request between a check and the change that depends on it.
export const activeSession=(rows:AdmissionRows,session:string,now:number)=>
  rows("SELECT 1 FROM tokens WHERE id=? AND kind='session' AND expires>?",session,now).length!==0
export const recentlyVerified=(rows:AdmissionRows,session:string,now:number)=>activeSession(rows,session,now)&&
  rows("SELECT 1 FROM tokens WHERE id=? AND kind='verified' AND expires>?",marker(session),now).length!==0
export function markVerified(rows:AdmissionRows,session:string,now:number){
  rows("INSERT OR REPLACE INTO tokens VALUES(?,'verified',?)",marker(session),now+verificationWindow)
}
export function endSession(rows:AdmissionRows,session:string){
  rows("DELETE FROM tokens WHERE id IN (?,?) AND kind IN ('session','verified')",session,marker(session))
}
export function endOtherSessions(rows:AdmissionRows,session:string,now:number){
  rows('DELETE FROM tokens WHERE expires<=?',now)
  rows("DELETE FROM tokens WHERE kind='verified' AND id<>?",marker(session))
  return rows("DELETE FROM tokens WHERE kind='session' AND id<>? RETURNING id",session).length
}
export function listAccess(rows:AdmissionRows,session:string,proven:boolean,now:number):
  Pick<PasskeyAccess,'passkeys'|'verified'|'removable'|'otherSessions'>{
  const passkeys=rows('SELECT passkeys.id,created,at FROM passkeys LEFT JOIN passkey_use USING(id) ORDER BY created,passkeys.id')
  return {
    passkeys:passkeys.map(p=>({id:String(p.id),created:iso(Number(p.created)),lastUsed:p.at===null?null:iso(Number(p.at))})),
    verified:recentlyVerified(rows,session,now),removable:passkeys.length>1||proven,
    otherSessions:rows("SELECT id FROM tokens WHERE kind='session' AND id<>? AND expires>?",session,now).length
  }
}
// Keep one proven way in: another passkey, or a GitHub sign-in the owner has
// already completed. Owner codes need access outside the workspace.
export function removePasskey(rows:AdmissionRows,id:string,proven:boolean):'removed'|'missing'|'last'{
  if(!rows('SELECT 1 FROM passkeys WHERE id=?',id).length)return 'missing'
  if(!proven&&!rows('SELECT 1 FROM passkeys WHERE id<>? LIMIT 1',id).length)return 'last'
  rows('DELETE FROM passkeys WHERE id=?',id)
  rows('DELETE FROM passkey_use WHERE id=?',id)
  return 'removed'
}
