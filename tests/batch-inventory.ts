import * as Effect from 'effect/Effect'
import type {OwnedPage} from '../scripts/history.ts'
import {recentFirst,snapshotLimits,type Deployment,type Project,type Issue,type Pull} from '../shared/model.ts'
import {required} from '../scripts/runtime.ts'

// Synthetic cursor input for the offline bounded-concurrency policy tests.
// There is no GitHub CLI, token, network client or publication path here.
type Page={data:{viewer:{login:string;repositories:{totalCount:number;pageInfo:{hasNextPage:boolean;endCursor:string};
  nodes:{owner:{login:string};name:string;databaseId:number;primaryLanguage:{name:string}|null;isPrivate:boolean;
    isFork:boolean;isArchived:boolean;pushedAt:string|null;updatedAt:string;defaultBranchRef:{name:string;target:{oid:string}}|null}[]}}}}
export const inventory=Effect.fn('github.inventory')(function*(expected:string|undefined,visit:OwnedPage,loadPage:(after:string)=>Effect.Effect<Page,Error>){
  const projects:Project[]=[],pulls:Pull[]=[],issues:Issue[]=[],deployments:Deployment[]=[],notices:string[]=[]
  const ids=new Set<string>(), cursors=new Set<string>()
  let after='', owner='', count=0, pages=0
  do {
    const response=yield* loadPage(after)
    pages++
    const viewer = response.data.viewer
    if(expected && expected!==viewer.login)return yield* Effect.fail(Error('Local snapshot belongs to another owner'))
    if(!viewer.login||owner&&owner!==viewer.login)return yield* Effect.fail(Error('GitHub account changed during sync'))
    owner=viewer.login
    const connection=viewer.repositories
    if(pages>1&&count!==connection.totalCount)return yield* Effect.fail(Error('Project count changed during import. Please sync again.'))
    count=connection.totalCount
    yield* required(count<=snapshotLimits.projects,'The owned project list exceeds the workspace limit.')
    const first=projects.length
    for (const r of connection.nodes){
      if(r.owner.login!==owner) return yield* Effect.fail(Error('Only repositories owned by this GitHub account may be imported'))
      const projectId='gh-'+r.databaseId
      yield* required(Number.isSafeInteger(r.databaseId)&&!ids.has(projectId),'Invalid or duplicate project during inventory.')
      ids.add(projectId)
      projects.push({id:projectId,owner,name:r.name,source:'github',language:r.primaryLanguage?.name??null,
        private:r.isPrivate,fork:r.isFork,archived:r.isArchived,updatedAt:r.pushedAt??r.updatedAt,
        branch:r.defaultBranchRef?.name??'main',head:r.defaultBranchRef?.target.oid??null})
    }
    after=connection.pageInfo.hasNextPage?connection.pageInfo.endCursor:''
    if(connection.pageInfo.hasNextPage){
      yield* required(!!after&&!cursors.has(after)&&projects.length>first&&projects.length<count,'Inconsistent GitHub cursor. Please sync again.')
      cursors.add(after)
    }else yield* required(projects.length===count,'Project count changed during import. Please sync again.')
    yield* visit(projects.slice(first),count)
  } while(after)
  return {pages,projects:projects.sort(recentFirst),pulls:pulls.sort(recentFirst),issues:issues.sort(recentFirst),deployments:deployments.sort(recentFirst),owner,notices}
})
