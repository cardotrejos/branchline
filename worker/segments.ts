import * as S from 'effect/Schema'
import {snapshotHeader,snapshotSchema,snapshotLimits,strict,type Snapshot} from '../shared/model'
import {fields,type Column,type Part} from '../shared/transfer'

export function sameRecords(a:Snapshot,b:Snapshot){
  return a.owner===b.owner&&a.projects===b.projects&&a.runs===b.runs&&a.issues===b.issues&&
    a.pulls===b.pulls&&a.deployments===b.deployments
}

// A group starts and ends at a record boundary. It may span multiple wire
// parts for a very large job tree. Bind reuse to field, position within the
// JSON array, exact byte counts and all digests, never to the slot alone.
type Group={key:string;from:number;to:number;prefix:string;suffix:string}
type Layout=Map<Column,Group[]>
export type Verified={
  parts:readonly Part[];data:Snapshot;layout:Layout;blocks:Map<string,Snapshot[Column]>
}
function requireShape(ok:unknown):asserts ok{
  if(!ok)throw Error('Invalid snapshot layout.')
}
export function groupParts(parts:readonly Part[]):Layout{
  requireShape(parts[0]?.field==='header'&&!parts[0].more)
  const layout:Layout=new Map()
  let at=1
  for(const field of fields){
    const groups:Group[]=[]
    requireShape(parts[at]?.field===field)
    while(parts[at]?.field===field){
      const from=at
      while(parts[at].more){
        at++
        requireShape(parts[at]?.field===field)
      }
      at++
      const first=!groups.length,last=parts[at]?.field!==field
      const prefix=first?',"' +field+'":[':','
      const suffix=last?(field==='notices'?']}':']'):''
      const key=JSON.stringify([field,first,last,parts.slice(from,at).map(p=>[p.sha256,p.bytes])])
      groups.push({from,to:at,prefix,suffix,key})
    }
    layout.set(field,groups)
  }
  requireShape(at===parts.length)
  return layout
}

// Returning undefined for a slot means the same verified text is already at
// this position in the committed SQLite snapshot. Moved parts still get copied.
export function retained(layout:Layout,parts:readonly Part[],previous?:Verified){
  const keep=new Set<number>()
  if(previous)for(const groups of layout.values())for(const group of groups){
    if(!previous.blocks.has(group.key))continue
    for(let i=group.from;i<group.to;i++){
      const p=previous.parts[i]
      if(p&&p.sha256===parts[i].sha256&&p.bytes===parts[i].bytes)keep.add(i)
    }
  }
  return keep
}

export function decodeSegments(layout:Layout,parts:readonly Part[],chunks:readonly (string|undefined)[],previous?:Verified):Verified{
  const stamp=chunks[0]+'}'
  const header=S.decodeUnknownSync(snapshotHeader,strict)(JSON.parse(stamp))
  requireShape(JSON.stringify(header)===stamp)
  const blocks:Verified['blocks']=new Map()
  function read<K extends Column>(field:K):Snapshot[K]{
    const groups=layout.get(field)!
    const prior=previous?.layout.get(field)
    const same=prior&&groups.length===prior.length&&groups.every((group,i)=>group.key===prior[i].key)
    const all:unknown[]=[]
    for(const {key,from,to,prefix,suffix} of groups){
      let rows=previous?.blocks.get(key)
      if(!rows){
        const text=chunks.slice(from,to).join('')
        requireShape(text.startsWith(prefix)&&text.endsWith(suffix))
        const raw='['+text.slice(prefix.length,text.length-suffix.length)+']'
        rows=S.decodeUnknownSync(snapshotSchema.fields[field],strict)(JSON.parse(raw))
        requireShape((rows.length||groups.length===1)&&JSON.stringify(rows)===raw)
      }
      blocks.set(key,rows)
      if(!same){
        requireShape(all.length+rows.length<=snapshotLimits[field])
        for(let i=0;i<rows.length;i++)all.push(rows[i])
      }
    }
    // The schema above validates each group against this exact field. A
    // cache hit preserves array identity, including for projections.
    return same&&previous?previous.data[field]:all as Snapshot[K]
  }
  const data={...header,projects:read('projects'),pulls:read('pulls'),issues:read('issues'),
    runs:read('runs'),deployments:read('deployments'),notices:read('notices')}
  return {layout,parts,data,blocks}
}
