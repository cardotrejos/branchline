import * as S from 'effect/Schema'
import * as Effect from 'effect/Effect'
import {parseArgs} from 'node:util'
import {attempt,required} from './runtime.ts'

export const accountId=S.String.check(S.isPattern(/^[a-f0-9]{32}$/))
export const manifest=S.Struct({
  version:S.String.check(S.isPattern(/^[0-9]+\.[0-9]+\.[0-9]+$/)),
  artifact:S.String.check(S.isPattern(/^[a-f0-9]{64}$/))
})
export const options=Effect.fn('installer.options')(function*(args:string[]){
  const {values}=yield* attempt(()=>parseArgs({args,strict:true,allowPositionals:false,options:{
    help:{type:'boolean',short:'h'},check:{type:'boolean'},plan:{type:'boolean'},open:{type:'boolean'},
    code:{type:'boolean'},yes:{type:'boolean'},account:{type:'string'},'no-open':{type:'boolean'}
  }}))
  yield* required([values.check,values.plan,values.open].filter(Boolean).length<=1,'Choose only one of --check, --plan and --open.')
  yield* required(!values.code||!values['no-open'],'Choose either --no-open or --code.')
  yield* required(!(values.plan&&values.yes),'A plan cannot include --yes.')
  yield* required(!values.open||!values['no-open'],'--open requires a sign-in method.')
  yield* required(values.account===undefined||S.is(accountId)(values.account),'Expected a 32-character Cloudflare account ID.')
  return values
})
export function validateOrigin(origin:string){
  return required(/^https:\/\/branchline-oss[.][a-z0-9-]+[.]workers[.]dev$/.test(origin),'Unexpected installation URL.')
}
