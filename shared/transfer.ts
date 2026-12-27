import * as S from 'effect/Schema'
import type {Snapshot} from './model.ts'

export const snapshotLimit=12*1024*1024
export const maxChunk=120_000
export const batchSize=8
const int=(min:number,max:number)=>S.Number.check(S.isInt(),S.isGreaterThanOrEqualTo(min),S.isLessThanOrEqualTo(max))
const generation=int(1,0xffff_ffff)
const index=int(0,1023)
export const fields=['projects','pulls','issues','runs','deployments','notices'] as const
export type Column=typeof fields[number]
const part=S.Struct({field:S.Literals(['header',...fields]),more:S.optional(S.Literal(true)),sha256:S.String.check(S.isPattern(/^[\w-]{43}$/)),bytes:int(1,3*maxChunk)})
// Progress is advisory. It is bound to a live owner generation and contains
// no project identifiers, provider errors or user-provided text.
const steps=['projects','histories','jobs','publish'] as const
export const progress=S.Struct({
  step:S.Literals(steps),done:int(0,25000),total:int(1,25000)
}).check(S.makeFilter(p=>p.done<=p.total&&(p.step==='publish'?p.done===0&&p.total===1:p.step==='jobs'||p.total<=2000)))
export type Progress=typeof progress.Type
export const started=S.Struct({generation,issued:S.Boolean})
export const terminal=S.Struct({generation})
export const manifest=S.Struct({generation,parts:S.Array(part).check(S.isMinLength(1),S.isMaxLength(1024))})
export const missing=S.Struct({missing:S.Array(index).check(S.isMaxLength(1024))})
export const stage=S.Struct({generation,parts:S.Array(S.Struct({
  index,content:S.String.check(S.isMinLength(1),S.isMaxLength(maxChunk),S.makeFilter(s=>!/[\uD800-\uDFFF]/u.test(s)))
})).check(S.isMinLength(1),S.isMaxLength(batchSize))})
export type Manifest=typeof manifest.Type
export type Stage=typeof stage.Type
export type Part=typeof part.Type

// Each section starts a fresh part. Cut long histories at UTC day boundaries
// when possible, so inserting today's runs does not shift the entire month.
// Concatenation is ordinary snapshot JSON readable by the previous Worker.
type Fragment={field:Part['field'];more?:true;content:string}
export function sections(data:Snapshot){return fragments(data).map(f=>f.content)}
export function fragments(data:Snapshot){
  const {version,owner,syncedAt,since}=data
  const parts:Fragment[]=[{field:'header',content:JSON.stringify({version,owner,syncedAt,since}).slice(0,-1)}]
  for(const key of fields){
    let current=',"'+key+'":['
    let day=''
    let first=true
    for(const row of data[key]){
      const date=typeof row==='object'&&'startedAt' in row?row.startedAt.slice(0,10):''
      const text=(first?'':',')+JSON.stringify(row)
      if(current.length>=24000&&(date!==day||current.length+text.length>maxChunk)){
        parts.push({field:key,content:current})
        current=''
      }
      current+=text
      while(current.length>maxChunk){
        const end=/[\uD800-\uDBFF]/.test(current[maxChunk-1])?maxChunk-1:maxChunk
        parts.push({field:key,content:current.slice(0,end),more:true})
        current=current.slice(end)
      }
      first=false
      day=date
    }
    const suffix=key==='notices'?']}':']'
    if(current.length+suffix.length>maxChunk){parts.push({field:key,content:current,more:true});current=''}
    parts.push({field:key,content:current+suffix})
  }
  return parts
}
