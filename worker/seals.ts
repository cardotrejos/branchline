import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {strict,type Run} from '../shared/model'
import {maxArtifactBytes,projectPayload,type ProjectPayload,type Recipe} from '../shared/project-ci'
import {rpc} from './common'

export const reviewLifetime=24*60*60*1000
const limit=48*1024*1024
const chunkSize=384*1024

// Same canonical ordering and domain separator as the independent Alchemy
// deployer. This runs outside a storage transaction, followed by a lease check.
export const inspectSeal=Effect.fn('ci.inspectSeal')(function*(mode:Recipe['deploy'],bundle:ProjectPayload){
  let total=0
  const {files,artifact}=bundle
  for(const [i,file] of files.entries()){
    if(file.body.length%4||i>0&&files[i-1].path>=file.path)return null
    total+=file.body.length/4*3-(file.body.endsWith('==')?2:file.body.endsWith('=')?1:0)
    if(total>maxArtifactBytes)return null
    const canonical=yield* Effect.try(()=>btoa(atob(file.body))===file.body).pipe(Effect.orElseSucceed(()=>false))
    if(!canonical)return null
  }
  if(mode==='static'?!files.some(f=>f.path==='index.html'&&f.body):
    mode!=='worker'||files.length!==1||files[0].path!=='main.js'||!files[0].body)return null
  const content=[mode,...files.flatMap(f=>[f.path,f.body]),''].join('\0')
  const bytes=yield* rpc(()=>crypto.subtle.digest('SHA-256',new TextEncoder().encode(content)))
  const hex=Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('')
  return hex===artifact?{bytes:total,files:files.length}:null
})

// Keep release bytes out of the workspace, export, logs and public routes.
// All writes and removals share the same transaction as the run state.
export class Seals {
  constructor(private sql:SqlStorage){
    sql.exec('CREATE TABLE IF NOT EXISTS ci_seal(id TEXT PRIMARY KEY,project TEXT,expires INTEGER,size INTEGER,identity TEXT)')
    sql.exec('CREATE TABLE IF NOT EXISTS ci_chunk(id TEXT,part INTEGER,body TEXT,PRIMARY KEY(id,part))')
  }
  private identity(run:Run){
    const r=run.review
    return JSON.stringify([run.id,run.projectId,run.branch,run.sha,run.fingerprint,r?.id,r?.producer,r?.policy,
      r?.studio,r?.previous,r?.target,r?.mode,r?.expiresAt,r?.artifact])
  }
  clear(id:string){
    this.sql.exec('DELETE FROM ci_chunk WHERE id=?',id)
    this.sql.exec('DELETE FROM ci_seal WHERE id=?',id)
  }
  forget(project:string){
    for(const {id} of this.sql.exec<{id:string}>('SELECT id FROM ci_seal WHERE project=?',project).toArray())this.clear(id)
  }
  expire(){
    for(const {id} of this.sql.exec<{id:string}>('SELECT id FROM ci_seal WHERE expires<=?',Date.now()).toArray())this.clear(id)
  }
  put(run:Run,bundle:ProjectPayload){
    this.expire()
    const body=JSON.stringify(bundle)
    const [{used}]=this.sql.exec<{used:number}>('SELECT coalesce(sum(size),0) AS used FROM ci_seal').toArray()
    if(body.length+used>limit||body.length>8*1024*1024||!run.review)return false
    this.sql.exec('INSERT INTO ci_seal VALUES(?,?,?,?,?)',run.id,run.projectId,Date.parse(run.review.expiresAt),
      body.length,this.identity(run))
    for(let i=0;i*chunkSize<body.length;i++)
      this.sql.exec('INSERT INTO ci_chunk VALUES(?,?,?)',run.id,i,body.slice(i*chunkSize,(i+1)*chunkSize))
    return true
  }
  has(run:Run){
    return !!this.sql.exec('SELECT id FROM ci_seal WHERE id=? AND identity=? AND expires>?',run.id,
      this.identity(run),Date.now()).toArray().length
  }
  read(run:Run){
    if(!this.has(run))return null
    const text=this.sql.exec<{body:string}>('SELECT body FROM ci_chunk WHERE id=? ORDER BY part',run.id)
      .toArray().map(row=>row.body).join('')
    try{
      const output=S.decodeUnknownSync(projectPayload,strict)(JSON.parse(text))
      return output.artifact===run.review?.artifact?output:null
    }catch{return null}
  }
}
