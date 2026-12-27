import * as S from 'effect/Schema'
import {deployment,item,outcome,project,pull,runSchema} from './model.ts'
import {projectSummary} from './project-ci.ts'
import {frameSchema,overviewQuery,ref} from './overview.ts'

const list=S.Literals(['projects','pulls','runs','deployments','issues'])
const page=S.Literals(['projects','pulls','runs','deployments','issues','project','settings'])
const term=S.String.check(S.isMaxLength(512))
const filter=S.String.check(S.isMaxLength(48))
export const catalogQuery=S.Struct({
  page,project:overviewQuery.fields.project,tab:filter,status:filter,period:filter,date:filter,q:term,
  offset:S.Number.check(S.isInt(),S.isGreaterThanOrEqualTo(0),S.isLessThanOrEqualTo(100_000)),
  focus:S.NullOr(ref)
})
const enrollment=S.Literals(['enabled','paused'])
export type Enrollment=typeof enrollment.Type
const catalogRow=S.Union([
  S.Struct({type:S.Literal('project'),entry:project,ci:S.optional(enrollment),history:S.Array(S.Struct({id:S.String,state:outcome})),pulls:S.Number}),
  S.Struct({type:S.Literal('run'),entry:runSchema,projectName:S.String}),
  S.Struct({type:S.Literal('deployment'),entry:deployment,projectName:S.String}),
  S.Struct({type:S.Literal('issue'),entry:item,projectName:S.String}),
  S.Struct({type:S.Literal('pull'),entry:pull,projectName:S.String,decision:S.String})
])
export const listing=S.Struct({
  section:list,rows:S.Array(catalogRow),total:S.Number,from:S.Number,average:S.NullOr(S.Number),hasClosed:S.Boolean
})
const productionRun=S.Struct({ref,number:runSchema.fields.number,sha:runSchema.fields.sha,state:outcome,
  stages:S.Array(S.Struct({name:S.String,state:outcome})),detail:S.String})
export const catalogSchema=S.Struct({
  ...frameSchema.fields,page,focus:S.NullOr(ref),
  project:S.NullOr(project),tab:S.Literals(['code','runs','deployments','pulls','issues']),
  counts:S.Struct({runs:S.Number,issues:S.Number,pulls:S.Number,deployments:S.Number}),
  ci:S.optional(projectSummary),
  pipeline:S.optional(S.Struct({latest:S.NullOr(productionRun),live:S.NullOr(S.Struct({ref,sha:runSchema.fields.sha}))})),
  listing:S.NullOr(listing),passkeys:S.Number,notices:S.Array(S.String),githubProjects:S.Number,
  transfer:S.optional(S.Struct({received:S.Number,total:S.Number}))
})
export const searchSchema=S.Struct({q:term})
export const resultsSchema=S.Array(S.Struct({
  title:S.String,line:S.String,ref:S.NullOr(ref),state:S.NullOr(outcome),source:project.fields.source,projectId:project.fields.id
}))
export const pageSize=25
export type ListPage=typeof list.Type
export type CatalogRow=typeof catalogRow.Type
export type CatalogQuery=typeof catalogQuery.Type
export type Catalog=typeof catalogSchema.Type
export type SearchResults=typeof resultsSchema.Type
export const match=(input:string,...parts:(string|number|null|undefined)[])=>
  parts.join(' ').toLowerCase().includes(input.trim().replace(/^#/,'').toLowerCase())
export const sourceName={branchline:'Branchline CI',local:'Local CLI',github:'GitHub',artifacts:'Cloudflare Git'}
export function tabs(p:typeof project.Type):('code'|Exclude<ListPage,'projects'>)[]{
  if(p.id==='local-branchline'&&p.source==='artifacts')return ['runs','deployments','code','pulls','issues']
  return p.source==='artifacts'?['code','runs','pulls','issues']:p.source==='local'?['runs','deployments']:
    ['runs','pulls','deployments','issues']
}
