import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import * as S from 'effect/Schema'
import {createHash} from 'node:crypto'
import {mkdir,mkdtemp,readFile,rm,writeFile,copyFile,rename} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {build} from 'esbuild'
import {pack} from './runner/transfer.ts'
import {manifest} from './installer-options.ts'
import {lockfile,lockInstaller,runtimePackages,stagingLock} from './installer-lock.ts'
import {attempt,capture,childExit,io,required,runCli} from './runtime.ts'
import {decodeRun} from '../shared/model.ts'

const metadata=S.Struct({version:S.String})
const output='.output/release'
const write=(path:string,bytes:string|Buffer)=>Effect.gen(function*(){
  yield* io(()=>mkdir(dirname(path),{recursive:true}))
  yield* io(signal=>writeFile(path,bytes,{signal}))
})
const read=(path:string)=>io(signal=>readFile(path,{signal,encoding:'utf8'}))
const archive=Effect.fn('release.pack')(function*(folder:string,target:string){
  const file=(yield* capture('npm',['pack','./'+folder,'--silent','--ignore-scripts','--pack-destination',output])).trim()
  yield* required(/^branchline-[a-z]+-[0-9.]+\.tgz$/.test(file),'Unexpected archive name.')
  yield* io(()=>rename(join(output,file),target))
  const hash=createHash('sha256').update(yield* io(signal=>readFile(target,{signal}))).digest('hex')
  return hash
})

// Package only checked-in public notices and the exact verified runtime files.
// Never archive the working directory, local CI reports or provider state.
runCli(Effect.scoped(Effect.gen(function*(){
  const id=process.argv[2]??''
  yield* required(/^local-[0-9a-f-]{36}$/.test(id),'Supply the run ID from npm run ci -- run.')
  const log=yield* read('.branchline/runs/'+id+'.json')
  const run=yield* attempt(()=>decodeRun(JSON.parse(log)))
  const {version}=yield* S.decodeUnknownEffect(S.fromJsonString(metadata))(yield* read('package.json'))
  const {artifact,files}=yield* pack()
  yield* required(run.id===id&&run.artifact===artifact&&run.state==='passed'&&run.jobs?.length===6&&
    run.jobs.every(j=>j.state==='passed'&&!j.reused)&&run.jobs[4].preview?.suites.every(s=>s.state==='passed'),
    'Run a fresh, full verification of this exact bundle before packing.')
  const release=yield* S.decodeUnknownEffect(manifest)({version,artifact})
  yield* io(()=>mkdir(output,{recursive:true}))
  const staging=yield* Effect.acquireRelease(io(()=>mkdtemp(output+'/build-')),
    folder=>io(()=>rm(folder,{recursive:true,force:true})).pipe(Effect.ignore))
  const cli=join(staging,'cli'),site=join(staging,'site')
  for(const dir of [cli,site]){
    yield* io(()=>mkdir(dir))
    yield* io(()=>copyFile('LICENSE',dir+'/LICENSE'))
    yield* write(dir+'/release.json',JSON.stringify(release)+'\n')
    for(const {path,body} of files){
      const dest=dir===cli?path:path.replace(/^\.output\//,'')
      yield* write(join(dir,dest),Buffer.from(body,'base64'))
    }
  }
  const common={version,license:'MIT',type:'module',repository:'github:cardotrejos/branchline'}
  yield* write(site+'/package.json',JSON.stringify({...common,name:'branchline-studio',private:true}))
  const lock=yield* read('package-lock.json')
  const source=yield* attempt(()=>JSON.parse(lock))
  const locked=yield* lockInstaller(yield* S.decodeUnknownEffect(lockfile)(source),runtimePackages)
  const installerPackage={...common,name:'branchline-installer',engines:{node:'>=24'},
    bin:{branchline:'cli.mjs','create-branchline':'cli.mjs'},...locked}
  yield* write(cli+'/package.json',JSON.stringify(installerPackage,null,2))
  // npm checks every integrity hash here, then packs only bundleDependencies.
  yield* write(cli+'/package-lock.json',JSON.stringify(stagingLock(source,installerPackage)))
  const staged=yield* childExit('npm',['ci','--omit=optional','--ignore-scripts','--no-audit','--no-fund'],{cwd:cli,timeout:240_000})
  yield* required(staged.code===0,'The installer dependencies do not match package-lock.json.')
  yield* io(()=>build({entryPoints:['scripts/install.ts'],outfile:cli+'/cli.mjs',platform:'node',target:'node24',
    packages:'external',format:'esm',bundle:true,banner:{js:'#!/usr/bin/env node'}}))
  const installer=yield* archive(cli,output+'/create-branchline.tgz')
  const studio=yield* archive(site,'deploy/studio.tgz')
  yield* write('deploy/studio.sha256',studio+'  studio.tgz\n')
  yield* write(output+'/SHA256SUMS',installer+'  create-branchline.tgz\n'+studio+'  studio.tgz\n')
  yield* Console.log('Packaged Branchline '+version+' · '+artifact)
})))
