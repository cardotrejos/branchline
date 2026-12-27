import {randomUUID} from 'node:crypto'
import {writeFile} from 'node:fs/promises'
import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import * as Schedule from 'effect/Schedule'
import {Deployment,type Release} from '../infra/deployment.ts'
import {publicValue,admin,verifyPrivacy} from './owner.ts'
import {io,required,stateDir} from './runtime.ts'
import {releaseDigest} from './artifact.ts'
import type {Run} from '../shared/model.ts'

const verify=Effect.fn('release.verify')(function*({url,version}:Release,git:boolean,artifact:string){
  yield* verifyPrivacy(url)
  const status=yield* admin(url,'/admin/status')
  yield* required(status.version===version,'Waiting for the expected release. No record created.')
  yield* required(status.bundle===artifact,'The active bundle does not match the verified release.')
  yield* required(!status.local&&(!git||status.git==='available'),'Check production bindings before syncing.')
})

export const deployVerified=Effect.fn('release.deploy')(function*(run:Run){
  const target=yield* Deployment
  const recovery=process.argv.includes('--prepare-restore')
  const stage=recovery?'recovery-'+randomUUID().slice(0,8):'production'
  const git=false
  const publicKey=yield* publicValue()
  const artifact=yield* releaseDigest()
  if(run.state!=='passed'||!artifact||run.artifact!==artifact)
    return yield* Effect.fail(Error('The verified Worker or dashboard is unavailable. Start a new run.'))
  const release=yield* target.apply({stage,publicKey,git,artifact})
  if(!release)return
  const {url,version}=release
  yield* Console.log('Deployed',url,version)
  yield* verify(release,git,artifact).pipe(Effect.retry({times:14,schedule:Schedule.spaced('2 seconds')}))
  if(recovery){
    yield* Console.log('Use BRANCHLINE_ORIGIN='+url+' for restore. The active profile was left unchanged.')
    return
  }
  yield* io(()=>writeFile(stateDir+'/origin',url+'\n',{mode:0o600}))
  yield* admin(url,'/admin/run',run)
  yield* admin(url,'/admin/release',{runId:run.id,version,deployer:release.deployer})
  yield* Console.log('Verified private access, matched the live version and recorded the deployment.')
})
