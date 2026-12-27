import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {projectTick,buildProject,releaseProject} from '../../worker/project-runner'
import {workerTask} from '../../worker/runtime'
import type {RunnerEnv} from '../../worker/runner'
import {projectTarget,type ProjectPayload,type ProjectTicket} from '../../shared/project-ci'

// This worker exists only inside the Miniflare test. Keep the controller, Blood
// scheduler, Studio and progress protocol real, substitute only process I/O.
const bytes=(text:string)=>new TextEncoder().encode(text)
const artifact='b2e20dd6c1881abe5022b3ada070a8aad4058f397849f677f22e3f54f5a90f5d'
const version='77777777-0000-4777-8000-111111111111'
const fixture=S.Struct({scenario:S.Literals(['pass','fail','mismatch','deploy','hold','lost','readback','approved','wrong'])})
export default {
  fetch(req:Request,env:RunnerEnv){
    return workerTask(Effect.gen(function*(){
      const {scenario}=yield* S.decodeUnknownEffect(fixture)({scenario:new URL(req.url).pathname.slice(1)})
      const calls:string[]=[],faults:string[]=[]
      const instance=(run:ProjectTicket,trusted:boolean)=>({
        exec(argv:string[],options:ContainerExecOptions){
          return workerTask(Effect.sync(()=>{
            const vars=options.env??{},input=options.stdin
            const start=argv[0],clone=start==='git'&&argv[1]==='clone'
            const cmd=start==='sh'?argv.at(-1)!:start==='git'?argv[1]:start==='realpath'?start:argv[3]
            calls.push(cmd)
            if(!trusted&&options.user!=='node')faults.push('build user')
            if(!trusted&&(JSON.stringify(vars).includes(env.DEPLOY_TOKEN)||JSON.stringify(vars).includes(env.PROJECT_DEPLOY_TOKEN!)))
              faults.push('provider credential in build')
            if(trusted&&(cmd!=='scripts/runner/project-deploy.ts'||vars.CLOUDFLARE_API_TOKEN!==env.PROJECT_DEPLOY_TOKEN||
              vars.CLOUDFLARE_API_TOKEN===env.DEPLOY_TOKEN))faults.push('wrong release command or credential')
            if(clone&&(!vars.GIT_CONFIG_VALUE_0?.startsWith('Authorization: Basic ')||
              !argv.includes('https://github.com/sample/'+run.name+'.git')||!argv.includes('--no-checkout')))faults.push('git transport')
            if(!clone&&vars.GIT_CONFIG_VALUE_0)faults.push('checkout credential outside git')
            if(start==='sh'&&options.cwd!=='/workspace/source/apps/site')faults.push('working directory')
            return {kill:()=>{},output:()=>workerTask(Effect.gen(function*(){
              if(input&&input!=='pipe')yield* Effect.tryPromise(()=>new Response(input).text())
              const stdout=cmd==='realpath'?argv.at(-1)!:cmd==='rev-parse'?(scenario==='mismatch'?'0'.repeat(40):run.sha):
                cmd==='scripts/runner/project-pack.ts'?JSON.stringify({artifact,files:[{path:'index.html',body:'YQ=='}]}):
                trusted?JSON.stringify({artifact,version:scenario==='approved'?version.replace('77777777','88888888'):version,url:'https://'+projectTarget(run.projectId)+'.sample.workers.dev'}):
                'never-save-this\n'
              return {exitCode:scenario==='fail'&&cmd==='npm test'||trusted&&scenario==='lost'?1:0,stdout:bytes(stdout),stderr:bytes('')}
            }))}
          }))
        }
      }) as unknown as Container
      const runner={...env,ENABLED:'true',SLOTS:{getByName:(name:string)=>({
        projectBuild(run:ProjectTicket,restore=false){
          if(name!=='project-build-'+run.id)faults.push('builder reused')
          return workerTask(buildProject(runner,instance(run,false),run,restore))
        },
        projectDeploy(run:ProjectTicket,output:ProjectPayload){
          if(name!=='project-release-'+run.id)faults.push('deployer reused')
          return workerTask(releaseProject(runner,instance(run,true),run,output))
        }
      })}} as unknown as RunnerEnv
      yield* projectTick(runner)
      return Response.json({faults,calls})
    }))
  }
}
