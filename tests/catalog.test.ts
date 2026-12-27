import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import * as S from 'effect/Schema'
import {emptySnapshot,strict,type Dashboard,type Project,type Run} from '../shared/model.ts'
import {catalogSchema,resultsSchema,type CatalogQuery} from '../shared/catalog.ts'
import {overviewIndex,reference} from '../shared/overview.ts'
import {catalogFor,catalogIndex,searchFor} from '../worker/catalog.ts'

const now='2026-12-25T12:00:00.000Z'
const p:Project={owner:'owner',id:'gh-1',source:'github',name:'editor',language:'Blood',branch:'main',private:true,
  archived:false,fork:false,updatedAt:now,head:'a'.repeat(40)}
const runs:Run[]=Array.from({length:77},(_,i)=>({id:'run-'+i,projectId:p.id,source:'github',attempt:1,number:1000+i,branch:'main',
  event:'push',sha:p.head!,title:'Verification '+i,name:'CI',startedAt:now,updatedAt:now,duration:i,state:i%2?'passed':'failed',
  jobs:[{name:'Private step details',duration:20,state:'passed',steps:[]}]}))
const data:Dashboard={...emptySnapshot('owner'),syncedAt:now,local:false,passkeys:0,projects:[p,{...p,id:'gh-2',name:'empty'}],
  runs,pins:['gh-2'],gitEnabled:true,notices:['Check limits'],threads:[],closedIssues:[],closedPulls:[],decisions:{},rates:{},
  projectRates:{},lastImport:now,sync:{connected:true,error:false,requested:null}}
const index=overviewIndex(data,new Set()),lookup=catalogIndex(data)
const read=(query:Partial<CatalogQuery>)=>{
  const view=catalogFor(data,index,lookup,{page:'runs',project:'',offset:0,q:'',period:'',date:'',tab:'',status:'',focus:null,...query})
  return S.decodeUnknownSync(catalogSchema,strict)(JSON.parse(JSON.stringify(view)))
}
test('the production link requires a receipt for the currently serving version',()=>{
  const project:Project={...p,id:'local-branchline',source:'artifacts',repositoryId:'production-test'}
  const run:Run={...runs[1],projectId:project.id,runner:'cloudflare',source:'artifacts'}
  const release={projectId:project.id,id:'worker-previous',runId:run.id,environment:'Production',state:'passed' as const,
    createdAt:now,updatedAt:now,branch:'main',sha:run.sha,actor:'Branchline CI'}
  const dashboard={...data,runs:[run],projects:[project],pins:[],deployments:[release]}
  const view=(version?:string)=>catalogFor(dashboard,overviewIndex(dashboard,new Set()),catalogIndex(dashboard),
    {page:'project',project:project.id,offset:0,q:'',period:'',date:'',tab:'runs',status:'',focus:null},version)
  assert.equal(view('previous').pipeline?.live?.sha,run.sha)
  assert.equal(view('pending').pipeline?.live,null)
  assert.equal(view().pipeline?.live,null)
})

test('the catalog pages without job trees and supports a bounded detail read',()=>{
  const view=read({})
  assert.equal(view.listing?.rows.length,25)
  assert.equal(view.listing?.average,38)
  assert.equal(view.listing?.total,77)
  assert.deepEqual(view.notices,[])
  assert.doesNotMatch(JSON.stringify(view),/Private step details/)
  const focus=reference({type:'run',entry:runs[70]})
  const selected=read({focus})
  assert.equal(selected.detail?.runs.length,1)
  assert.equal(selected.detail?.runs[0].jobs?.[0].name,'Private step details')
  assert.equal(read({focus:{...focus,attempt:2}}).detail,null)
  const pages=[0,25,50,75].flatMap(offset=>read({offset}).listing!.rows.map(r=>r.entry.id))
  assert.deepEqual(pages,runs.map(r=>r.id))
  assert.equal(read({offset:100}).listing?.from,0)
  assert.equal(read({q:'#1011'}).listing?.rows[0].entry.id,'run-11')
  assert.equal(read({project:p.id,status:'failed'}).listing?.total,39)
  assert.equal(read({date:'2026-12-23'}).listing?.total,0)
  assert.equal(read({period:'7'}).listing?.total,77)
  assert.equal(read({page:'settings'}).notices.length,1)
})
test('project order, scoped totals, pinned filters and missing projects stay distinct',()=>{
  const all=read({page:'projects'}).listing!
  assert.equal(all.rows[0].entry.id,'gh-2')
  assert.equal(all.rows[1].type,'project')
  if(all.rows[1].type==='project')assert.equal(all.rows[1].history.length,15)
  assert.equal(read({page:'projects',status:'pinned'}).listing?.total,1)
  assert.equal(read({page:'projects',status:'active'}).listing?.total,1)
  assert.equal(read({page:'project',project:p.id}).counts.runs,77)
  assert.equal(read({page:'project',project:'gh-2'}).listing?.total,0)
  assert.equal(read({page:'project',project:'gh-3'}).listing,null)
})
test('search returns ordered references without unrelated job or discussion data',()=>{
  const search=(q:string)=>S.decodeUnknownSync(resultsSchema,strict)(searchFor(data,index,q))
  assert.equal(search('')[0].projectId,'gh-2')
  assert.equal(search('editor')[0].ref,null)
  assert.equal(search('#1011')[0].ref?.id,'run-11')
  assert.equal(search('CI').length,35)
  assert.doesNotMatch(JSON.stringify(search('CI')),/Private step details/)
  assert.equal(search('unmatched query').length,0)
})
