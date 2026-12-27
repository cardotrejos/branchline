import * as Arr from 'effect/Array'
import * as Order from 'effect/Order'
import type {Dashboard, Deployment, Pull, Run} from './model.ts'

const newest=<A>(field:(row:A)=>string)=>Order.mapInput(Order.flip(Order.Number),(row:A)=>Date.parse(field(row)))

export type Attention =
  | {type:'run'; entry:Run; reason:string}
  | {type:'pull'; entry:Pull; reason:string}
  | {type:'deployment'; entry:Deployment; reason:string}

// Track the newest attempt first. An older failure must never resurface just
// because the replacement finished sooner. GitHub reorders inactive deployments.
export function latestDeployments(rows:Deployment[]) {
  const latest=new Map<string,Deployment>()
  for(const dep of rows){
    const key=JSON.stringify([dep.projectId,dep.environment,!!dep.url])
    const last=latest.get(key)
    if(!last || Date.parse(dep.createdAt)>Date.parse(last.createdAt))latest.set(key,dep)
  }
  return Arr.sort(latest.values(),newest<Deployment>(d=>d.createdAt))
}

export function attentionFor(data:Pick<Dashboard,'projects'|'pulls'|'runs'|'deployments'|'decisions'|'syncedAt'>,blocked:ReadonlySet<string>,deployments=latestDeployments(data.deployments)) {
  const list:Attention[]=[]
  const projects=new Map(data.projects.filter(p=>!p.archived).map(p=>[p.id,p]))
  const start=Date.parse(data.syncedAt.slice(0,10)+'T00:00:00Z')-29*86_400_000
  const openHeads=new Set<string>()
  for(const entry of data.pulls){
    if(!projects.has(entry.projectId))continue
    openHeads.add(entry.projectId+'-'+entry.head)
    const reason=data.decisions[entry.id]
    if(blocked.has(entry.id)){
      list.push({type:'pull',entry,reason})
    }
  }
  const winners=new Map<string,Run>()
  for(const entry of data.runs){
    const project=projects.get(entry.projectId)
    if(!project || Date.parse(entry.startedAt)<start)continue
    // The current PR head and its rollup are authoritative for pull-driven jobs.
    // Closed PRs and superseded SHA failures should not compete for attention.
    if(entry.event.startsWith('pull_request'))continue
    const key=JSON.stringify([entry.projectId,entry.source,entry.source==='branchline'?'':entry.workflowId??entry.name,entry.branch])
    const last=winners.get(key)
    if(!last||Date.parse(entry.startedAt)>Date.parse(last.startedAt))winners.set(key,entry)
  }
  // A tie uses source order. Sorting the winners preserves the original
  // priority for equal update timestamps without sorting all historical runs.
  for(const entry of Arr.sort(winners.values(),newest<Run>(run=>run.startedAt))){
    const project=projects.get(entry.projectId)!
    if(entry.source==='branchline'&&entry.review?.state==='waiting'&&entry.state==='queued'){
      list.push({type:'run',entry,reason:'Approval required'})
      continue
    }
    if(entry.source==='branchline'&&entry.intent?.state==='unknown'){
      list.push({type:'run',entry,reason:'Verify deployment'})
      continue
    }
    if(entry.state!=='failed' || entry.source!=='branchline'&&openHeads.has(entry.projectId+'-'+entry.sha))continue
    if(entry.branch!==project.branch&&!entry.checksOnly&&(entry.source==='github'||entry.source==='branchline'))continue
    list.push({type:'run',entry,reason:'CI failed'})
  }
  for(const entry of deployments){
    if(entry.state==='failed' && projects.has(entry.projectId) && Date.parse(entry.createdAt)>=start){
      list.push({type:'deployment',entry,reason:'Deploy failed'})
    }
  }
  // A batch of dependency updates shouldn't bury a contributor's blocked change.
  const automatic=(a:Attention)=>Number(a.type==='pull' && /^(dependabot|renovate)(\[bot\])?$/i.test(a.entry.author??''))
  return Arr.sort(list,Order.combine(Order.mapInput(Order.Number,automatic),newest<Attention>(item=>item.entry.updatedAt)))
}
