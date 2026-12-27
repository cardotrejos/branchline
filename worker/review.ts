import * as Effect from 'effect/Effect'
import type {Change,Comparison,NativeThread,Pull} from '../shared/model'
import {check,rpc} from './common'

// Never resolve the two refs for content. Both sides of this proposal are
// immutable. Reading the live refs only tells the reviewer whether they moved.
export const compare=Effect.fn('review.compare')(function*(repo:ArtifactsRepo,thread:NativeThread,pull:Pull,path?:string){
  const {head,base}=thread
  check(base&&head,400,'Select a pull request with recorded commits.')
  const [left,right,refs]=yield* Effect.all([
    rpc(()=>repo.readTree({ref:base,recursive:true,limit:1000})),
    rpc(()=>repo.readTree({ref:head,recursive:true,limit:1000})),
    rpc(()=>repo.listRefs({prefix:'refs/heads/'}))
  ],{concurrency:3})
  check(left&&right,404,'A commit in this proposal is no longer available.')
  check(!left.incomplete&&!right.incomplete&&!left.truncated&&!right.truncated,413,'This comparison exceeds the 1,000-entry limit. Compare the commits in a local clone.')
  const files=(list:ArtifactsTreeListing)=>new Map(list.entries.filter(f=>f.type!=='tree').map(f=>[f.path,f]))
  const before=files(left),after=files(right)
  const paths=[...new Set([...before.keys(),...after.keys()])].sort()
  const changes:Change[]=[]
  for(const path of paths){
    const a=before.get(path),b=after.get(path)
    if(a?.hash===b?.hash&&a?.mode===b?.mode)continue
    changes.push({path,state:!a?'Added':!b?'Deleted':'Modified',oldMode:a?.mode??null,newMode:b?.mode??null})
  }
  if(!path){
    const current=new Map(refs.refs.map(r=>[r.shortName,r.hash]))
    return {changes,moved:current.get(pull.base)!==base||current.get(pull.branch)!==head} satisfies Comparison
  }
  check(changes.some(c=>c.path===path),404,'That path did not change.')
  const text=Effect.fn('review.text')(function*(blob:ArtifactsTreePathEntry|undefined){
    if(!blob)return ''
    check(blob.type!=='gitlink'&&(blob.size??Infinity)<=96000,413,'Only text blobs up to 96 KB can be compared here.')
    const value=yield* rpc(()=>repo.readBlob(blob.hash))
    check(value&&value.size<=96000,413,'File is too large to compare here.')
    const content=yield* rpc(()=>value.text())
    check(!content.includes('\0')&&!content.includes('\uFFFD'),415,'Binary or non-UTF-8 content. Compare this file locally.')
    return content
  })
  const [original,revised]=yield* Effect.all([text(before.get(path)),text(after.get(path))],{concurrency:2})
  return {original,revised}
})
