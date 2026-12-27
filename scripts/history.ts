import * as Effect from 'effect/Effect'
import * as Queue from 'effect/Queue'
import * as Result from 'effect/Result'
import type {Project,Run,Snapshot} from '../shared/model.ts'
import type {Progress} from '../shared/transfer.ts'
import {type planReads,RateLimit} from './coverage.ts'
import {required} from './runtime.ts'

type Planner=ReturnType<typeof planReads>
type Read=ReturnType<Planner['complete']>[number]
type Inventory=Pick<Snapshot,'owner'|'projects'|'pulls'|'issues'|'deployments'|'notices'>&{pages:number}
export class InventoryChanged extends Error {
  constructor(){super('Repository identity changed during the workflow read. Please sync again.')}
}
export type OwnedPage=(projects:readonly Project[],total:number)=>Effect.Effect<void,Error>

// One cursor reader and three workflow readers share a four-request budget.
// The cursor reader drains history too once it has reconciled the last page.
// Nothing is published until all siblings have completed successfully.
export const readHistories=Effect.fn('github.readHistories')(function*(
  planner:Planner,at:string,inventory:(page:OwnedPage)=>Effect.Effect<Inventory,Error>,
  load:(project:Project,from:string)=>Effect.Effect<Run[],Error>,
  report:(p:Progress)=>void=()=>{}
){
  const pending=yield* Queue.bounded<Read|null>(30)
  const results=new Map<string,Result.Result<Run[],Error>>()
  let target=0,scanned=0
  const histories=()=>{if(target>0)report({step:'histories',done:results.size,total:target})}
  const drain=Effect.gen(function*(){
    for(;;){
      const read=yield* Queue.take(pending)
      if(!read)return
      const result=yield* Effect.result(load(read.project,read.from))
      if(Result.isFailure(result)&&(result.failure instanceof RateLimit||result.failure instanceof InventoryChanged))
        return yield* Effect.fail(result.failure)
      results.set(read.project.id,result)
      histories()
    }
  })
  const discover=Effect.gen(function*(){
    const started=new Set<string>()
    const data=yield* inventory((page,total)=>Effect.gen(function*(){
      scanned+=page.length
      if(total>0)report({step:'projects',done:scanned,total})
      for(const read of planner.early(page,total)){
        yield* required(!started.has(read.project.id),'Duplicate project during inventory.')
        started.add(read.project.id)
        yield* Queue.offer(pending,read)
      }
    }))
    const active=new Set(data.pulls.map(p=>p.projectId))
    for(const d of data.deployments)if(Date.parse(at)-Date.parse(d.updatedAt)<86_400_000)active.add(d.projectId)
    const reads=planner.complete(data.projects,active)
    target=reads.filter(r=>r.action!=='defer').length
    histories()
    for(const read of reads){
      yield* required(read.action!=='remove','Only owned GitHub projects can be synchronized.')
      if(started.delete(read.project.id)){
        yield* required(read.action==='full','Coverage changed during inventory. Please sync again.')
      }else if(read.action!=='defer')yield* Queue.offer(pending,read)
    }
    yield* required(!started.size,'Project list changed during inventory. Please sync again.')
    for(let i=0;i<4;i++)yield* Queue.offer(pending,null)
    yield* drain
    return {data,reads}
  })
  const [plan]=yield* Effect.all([discover,drain,drain,drain],{concurrency:4})
  return {...plan,results}
})
