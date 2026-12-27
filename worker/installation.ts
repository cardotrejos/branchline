import {createHash,timingSafeEqual} from 'node:crypto'
import * as S from 'effect/Schema'
import type {Env} from './common'

const secret=S.String.check(S.isPattern(/^[!-~]{32,128}$/))
export const ownerSetup=S.Struct({code:secret})
const fingerprint=(value:string)=>createHash('sha256').update(value,'utf8').digest()

// Cloudflare holds two independent secrets. The browser only sees the
// enrollment code, never the wrapping key. A new code provides recovery.
export function buttonKeys(env:Env){
  if(env.BRANCHLINE_INSTALL!=='button-v1'||env.OWNER_KEY||env.REPOS||env.GITHUB_VAULT_KEY)return
  const code=env.BRANCHLINE_OWNER_CODE,vault=env.BRANCHLINE_VAULT_SECRET
  if(!S.is(secret)(vault))return
  const key=fingerprint(vault).toString('base64url')
  if(!S.is(secret)(code)||code===vault)return {key}
  const expected=fingerprint(code)
  return {key,id:expected.toString('hex'),matches:(candidate:string)=>timingSafeEqual(expected,fingerprint(candidate))}
}
