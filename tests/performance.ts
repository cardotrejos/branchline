import * as Effect from 'effect/Effect'
import {strict as assert} from 'node:assert'
import {launch} from '@e2e-dev/core'
import {web} from '@e2e-dev/web/engine'
import {surface} from './web.ts'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {suite,step} from './runtime.ts'
import {localServer} from './local-server.ts'
import {checkGithub,decodeSnapshot,type Run,type Snapshot,type Archive} from '../shared/model.ts'

function generated(owner:string,syncedAt:string,projectCount:number,runCount:number):Snapshot {
  const date=(n:number)=>new Date(Date.parse(syncedAt)-n*1000).toISOString()
  const sha=(n:number)=>n.toString(16).padStart(40,'0')
  const projects=Array.from({length:projectCount},(_,i)=>({id:'gh-'+(7000000+i),name:'repo-'+i,owner,source:'github',
    language:'Blood',branch:'main',private:true,fork:false,archived:i%89===0,updatedAt:date(i),head:sha(i)}))
  const runs=Array.from({length:runCount},(_,i)=>({id:'run-'+(i+1),projectId:projects[i%projectCount].id,number:i+1,
    name:'Verify',title:'Check '+i,branch:'main',sha:sha(i),event:'push',source:'github',attempt:1,
    startedAt:date(i*90+80),updatedAt:date(i*90),duration:80,state:i%17===0?'failed':i%11===0?'canceled':'passed'}))
  const pulls=Array.from({length:Math.ceil(projectCount/2)},(_,i)=>({projectId:projects[i].id,id:'pr-'+i,title:'Review '+i,
    number:i+1,author:i%3===0?'dependabot[bot]':'human',updatedAt:date(i),createdAt:date(i+1),labels:[],comments:0,
    branch:'work',base:'main',head:sha(i),draft:i%13===0,checks:i%5===0?'failed':'unknown',review:'none',
    additions:1,deletions:1,files:1,conflicted:i%19===0}))
  const deployments=Array.from({length:projectCount},(_,i)=>({id:'d-'+i,projectId:projects[i].id,environment:'Production',
    branch:'main',state:i%23===0?'failed':'passed',sha:sha(i),actor:null,createdAt:date(i+10),updatedAt:date(i)}))
  return checkGithub(decodeSnapshot({version:1,owner,syncedAt,since:date(30*86400),projects,runs,pulls,deployments,issues:[],notices:[]}))
}

const summary=(samples:number[])=>{
  const sorted=[...samples].sort((a,b)=>a-b)
  const n=sorted.length
  const median=(sorted[Math.floor(n/2)]+sorted[Math.floor((n-1)/2)])/2
  return {median:+median.toFixed(2),p95:+sorted[Math.ceil(.95*n)-1].toFixed(2),max:+sorted[n-1].toFixed(2)}
}
// Measure signed write through two visible animation frames, then inspect the
// failing job and confirm recovery. No credentials or real repositories.
const visibility=Effect.fn('measure.visibility')(function*(home:string){
  const f=yield* localServer(home)
  const context=yield* Effect.acquireRelease(step(()=>launch(web({app:{url:f.origin},
    viewport:{width:1440,height:950},reducedMotion:'reduce'}),{timeout:5000})),b=>step(()=>b.dispose()).pipe(Effect.orDie))
  const {screen}=context
  const errors:string[]=[],requests:string[]=[]
  screen.errors.subscribe(e=>errors.push(e.name))
  // Poll in the page so the latency measurement still spans two visible frames.
  const frames=(predicate:string,arg=0)=>step(()=>screen.evaluate<boolean,number>(
    'arg => new Promise((resolve,reject)=>{const end=performance.now()+5000;'+
    'function check(){if(('+predicate+')(arg))resolve(true);else if(performance.now()>=end)reject(Error("Frame deadline"));else requestAnimationFrame(check)}check()})',arg))
  let number=0
  const base=Date.now()-120000
  const stamp=(n:number)=>new Date(base+n*1000).toISOString()
  const publish=(k:number,pass=false)=>{
    const data:Run={id:'local-test-'+k,projectId:'gh-7000001',source:'local',name:'Build '+k,workflowId:73981,
      number:0,attempt:1,startedAt:stamp(k),updatedAt:stamp(k+1),duration:1,event:'push',title:'Example',
      branch:'main',sha:'a'.repeat(32)+k.toString(16).padStart(8,'0'),state:pass?'passed':'failed',
      jobs:[{name:'Integration '+k,state:pass?'passed':'failed',steps:[],duration:1}]}
    return f.admin(f.origin,'/admin/run',data)
  }
  for(const [projects,runs] of [[103,1240],[2000,25000]]){
    const sample=generated('demo',stamp(number),projects,runs)
    yield* f.admin(f.origin,'/admin/import',sample)
    if(number===0){
      const ticket=yield* f.admin<{code:string}>(f.origin,'/admin/ticket')
      yield* step(()=>screen.navigate(f.origin))
      const cdp=surface(context).page()
      cdp.on<{request:{url:string}}>('Network.requestWillBeSent',({request})=>requests.push(new URL(request.url).pathname))
      yield* step(()=>cdp.send('Network.enable'))
      yield* step(()=>screen.getByLabel('One-time code').fill(ticket.code))
      yield* step(()=>screen.getByRole('button',{name:'Continue'}).tap())
      yield* frames(`()=>document.querySelector('.sync')?.getAttribute('title')?.includes('Live dashboard')`)
      yield* step(()=>cdp.send('Network.emulateNetworkConditionsByRule',{offline:false,matchedNetworkConditions:[
        {urlPattern:'',latency:75,downloadThroughput:1250000,uploadThroughput:1250000}]}))
    }
    yield* frames(`n=>document.querySelectorAll('.project-select option').length===n+1`,projects)
    const times:number[]=[],encoded:number[]=[],decoded:number[]=[]
    for(let i=-2;i<20;i++){
      const k=++number
      yield* step(()=>screen.evaluate(()=>{performance.clearResourceTimings();return true}))
      const start=performance.now()
      yield* publish(k)
      yield* frames(`id=>{
        const first=document.querySelector('.queue-row .subject b')
        const bounds=first?.getBoundingClientRect()
        if(first?.textContent!=='Build '+id||!bounds||bounds.width<1||bounds.top<0||bounds.bottom>innerHeight)return false
        if(document.documentElement.dataset.observed===String(id))return true
        document.documentElement.dataset.observed=String(id)
        return false
      }`,k)
      const elapsed=performance.now()-start
      const sizes=yield* step(()=>screen.evaluate(()=>{
        const list=(performance.getEntriesByType('resource') as PerformanceResourceTiming[]).filter(r=>r.name.includes('/api/overview'))
        return [list.at(-1)?.encodedBodySize??0,list.at(-1)?.decodedBodySize??0]
      }))
      if(i>=0){times.push(elapsed);encoded.push(sizes[0]||0);decoded.push(sizes[1]||0)}
    }
    const k=number
    yield* step(()=>screen.locator('.queue-row').first().focus())
    yield* step(()=>screen.keyboard.press('Enter'))
    yield* step(()=>screen.getByRole('dialog').getByText('Integration '+k,{exact:true}).waitFor())
    yield* step(()=>screen.keyboard.press('Escape'))
    yield* publish(++number,true)
    yield* frames(`()=>!Array.from(document.querySelectorAll('.subject b')).some(b=>b.textContent?.startsWith('Build '))`)
    console.log('Live updates',projects,runs,{milliseconds:summary(times),encodedBytes:summary(encoded),decodedBytes:summary(decoded)})
    assert.ok(summary(times).p95<1000,'A confirmed write should reach a visible queue in under one second.')
    assert.ok(encoded.every(n=>n>0&&n<4096),'Repeated updates should reuse the project directory.')
  }
  assert.deepEqual(errors,[])
  assert.ok(!requests.includes('/api/workspace'))
})
// Compare different kinds of changes with one warm-up per series.
const publication=Effect.fn('measure.publication')(function*(home:string){
  const {admin,origin,request,login}=yield* localServer(home)
  const {begin,transfer,prepareSnapshot}=yield* step(()=>import('../scripts/transfer.ts'))
  const base=Date.now()-120000
  let n=0
  for(const [projects,runs] of [[103,1240],[2000,25000]]){
    let sample=generated('demo',new Date(base+(++n)*1000).toISOString(),projects,runs)
    yield* transfer(origin,(yield* begin(origin)).generation,sample)
    if(projects===103)yield* login()
    yield* request('overview')
    for(const type of ['stamp','notice','deploy','run']){
      const times:number[]=[],reads:number[]=[]
      for(let i=-1;i<11;i++){
        const syncedAt=new Date(base+(++n)*1000).toISOString()
        sample={...sample,syncedAt}
        if(type==='notice')sample={...sample,notices:['Updated '+n]}
        if(type==='deploy')sample.deployments[0]={...sample.deployments[0],updatedAt:syncedAt}
        if(type==='run')sample.runs[0]={...sample.runs[0],updatedAt:syncedAt}
        const {generation}=yield* begin(origin)
        const {parts,chunks}=prepareSnapshot(sample)
        const {missing}=yield* admin<{missing:number[]}>(origin,'/admin/refresh/plan',{generation,parts})
        yield* admin(origin,'/admin/refresh/stage',{generation,parts:missing.map(index=>({index,content:chunks[index]}))})
        const start=performance.now()
        yield* admin(origin,'/admin/refresh/publish',{generation})
        const published=performance.now()
        const res=yield* request('overview')
        const json=yield* step(()=>res.json() as Promise<{lastImport:string}>)
        const read=performance.now()
        assert.equal(json.lastImport,syncedAt)
        if(i>=0){times.push(published-start);reads.push(read-published)}
      }
      const archive=yield* admin<Archive>(origin,'/admin/export')
      assert.ok(JSON.stringify(archive.imported)===JSON.stringify(sample))
      console.log('Worker milliseconds',projects,type,{publish:summary(times),read:summary(reads)})
    }
  }
})
suite(Effect.scoped(Effect.gen(function*(){
  const home=yield* Effect.acquireRelease(step(()=>mkdtemp(join(tmpdir(),'branchline-perf-'))),
    path=>step(()=>rm(path,{recursive:true,force:true,maxRetries:3})).pipe(Effect.orDie))
  yield* Effect.scoped(visibility(home))
  yield* Effect.scoped(publication(home))
})))
