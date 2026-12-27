import * as Schedule from 'effect/Schedule'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import * as Console from 'effect/Console'
import {createInterface} from 'node:readline/promises'
import {access,lstat,mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {Account,cfBin,credentials,inspect,reconcile,scopedEnv,vaultFor} from '../infra/cloudflare.ts'
import {workerName,validateBindings} from '../infra/target.ts'
import {admin,publicValue,verifyPrivacy} from './owner.ts'
import {openWorkspace} from './open-workspace.ts'
import {attempt,capture,childExit,io,missing,required,runCli,stateDir} from './runtime.ts'
import {accountId,manifest,options,validateOrigin} from './installer-options.ts'
import {releaseDigest} from './artifact.ts'
import {watchCli} from './watch.ts'

const help=`Branchline · Personal GitHub dashboard

branchline watch <PR> [options]   Watch a personal GitHub pull request locally
branchline watch --help           Show agent goals, flags and exit codes

Run with no options to install or update branchline-oss on Cloudflare.
  --check          Check the bundled files offline and exit
  --plan           Preview Alchemy changes without deploying
  --account ID     Select a Cloudflare account
  --open           Reopen an existing installation without deploying
  --code           Show a two-minute owner code in this terminal
  --no-open        Finish deployment without launching a browser
  --yes            Apply the reviewed account's plan without prompting
  --help           Show this message

Requires Node 24. Owner profiles live under ~/.branchline-oss/<account>.
Keep an encrypted backup of that directory. Never commit it.`

const ask=Effect.fn('install.ask')(function*(question:string){
  yield* required(process.stdin.isTTY&&process.stdout.isTTY,'Use an interactive terminal or specify --account and --yes --no-open.')
  return yield* Effect.acquireUseRelease(
    Effect.sync(()=>createInterface({input:process.stdin,output:process.stdout})),
    rl=>io(signal=>rl.question(question,{signal})),rl=>Effect.sync(()=>rl.close()))
})
const accounts=()=>capture(process.execPath,[cfBin,'auth','whoami','--json']).pipe(
  Effect.flatMap(S.decodeUnknownEffect(S.fromJsonString(Account))),
  Effect.mapError(()=>Error('Cloudflare sign-in is required.')))
const chooseAccount=Effect.fn('install.account')(function*(requested?:string){
  if(process.env.CLOUDFLARE_API_TOKEN){
    yield* required(requested&&S.is(accountId)(requested),'Supply --account ID with a Cloudflare API token.')
    return requested!
  }
  const {accounts:available}=yield* accounts().pipe(Effect.catch(()=>Effect.gen(function*(){
    yield* required(process.stdin.isTTY,'Run the installer in a terminal to sign in to Cloudflare.')
    yield* Console.log('Approve Cloudflare access in your browser.')
    const login=yield* childExit(process.execPath,[cfBin,'auth','login'],{timeout:300_000})
    yield* required(login.code===0,'Cloudflare sign-in did not complete.')
    return yield* accounts()
  })))
  yield* required(available.length>0,'No Cloudflare accounts available.')
  let chosen=requested
  if(!chosen&&available.length===1)chosen=available[0].id
  if(!chosen){
    yield* Console.table(available.map(({id,name},i)=>({number:i+1,name,id})))
    const n=Number(yield* ask('Choose a Cloudflare account number: '))
    chosen=available[n-1]?.id
  }
  yield* required(S.is(accountId)(chosen)&&available.some(entry=>entry.id===chosen),'Choose an account available to your cf profile.')
  return chosen!
})
const privateDirectory=Effect.fn('install.privateDirectory')(function*(path:string){
  yield* io(()=>mkdir(path,{mode:0o700})).pipe(Effect.catchIf(e=>(e as NodeJS.ErrnoException).code==='EEXIST',()=>Effect.void))
  const info=yield* io(()=>lstat(path))
  yield* required(info.isDirectory()&&(process.platform==='win32'||!(info.mode&0o077)),'Expected a private profile directory at '+path)
})
const enter=(path:string)=>Effect.acquireRelease(attempt(()=>{
  const previous=process.cwd()
  process.chdir(path)
  return previous
}),previous=>Effect.sync(()=>process.chdir(previous)))
const readOrigin=()=>io(signal=>readFile(join(stateDir,'origin'),{encoding:'utf8',signal})).pipe(
  Effect.map(value=>value.trim()),Effect.catchIf(missing,()=>Effect.succeed(undefined)))
const cli=Effect.gen(function*(){
  if(process.argv[2]==='watch')return yield* watchCli(process.argv.slice(3),new URL('./.output/worker/engine.wasm',import.meta.url))
  const flags=yield* options(process.argv.slice(2))
  if(flags.help)return yield* Console.log(help)
  yield* required(Number(process.versions.node.split('.')[0])>=24,'Install Node.js 24 or later.')
  const root=import.meta.dirname
  const bytes=yield* io(signal=>readFile(join(root,'release.json'),{encoding:'utf8',signal}))
  const release=yield* S.decodeUnknownEffect(S.fromJsonString(manifest))(bytes)
  const artifact=yield* releaseDigest(root)
  yield* required(artifact===release.artifact,'The installed files do not match this release.')
  yield* io(()=>access(cfBin))
  yield* Console.log('Branchline '+release.version+' · verified bundle '+release.artifact)
  if(flags.check)return
  yield* required(!flags.code||process.stdout.isTTY,'Owner codes require an interactive terminal.')
  yield* required(!process.env.BRANCHLINE_GITHUB_VAULT_KEY&&!process.env.BRANCHLINE_ORIGIN&&!process.env.BRANCHLINE_HOME,
    'Start in a terminal without existing Branchline configuration.')
  process.umask(0o077)
  const base=join(homedir(),'.branchline-oss')
  yield* privateDirectory(base)
  yield* enter(base)
  const account=yield* chooseAccount(flags.account??process.env.CLOUDFLARE_ACCOUNT_ID)
  yield* scopedEnv({CLOUDFLARE_ACCOUNT_ID:account})
  const profile=join(base,account)
  yield* privateDirectory(profile)
  yield* enter(profile)
  const lock=join(profile,'.installing')
  yield* Effect.acquireRelease(io(()=>mkdir(lock)).pipe(Effect.mapError(()=>Error('Installation locked. Check for another installer at '+lock))),
    ()=>io(()=>rm(lock,{recursive:true,force:true})).pipe(Effect.ignore))
  const stage='production',name=yield* workerName(stage)
  yield* Console.log('Cloudflare account '+account+' · '+name+' · one Worker and SQLite Durable Object. Cloudflare usage limits apply.')
  const auth=yield* credentials()
  const live=yield* inspect(auth,name)
  const previous=yield* readOrigin()
  if(previous)yield* validateOrigin(previous)
  yield* required(!!live||(!previous&&!flags.open),'Expected an existing Worker. Check the account and restore the original profile.')
  if(live){
    for(const file of ['owner.pem','github-production.key']){
      const item=yield* io(()=>lstat(join(stateDir,file))).pipe(Effect.mapError(()=>Error('Worker already exists. Restore its original owner profile.')))
      yield* required(item.isFile()&&(process.platform==='win32'||!(item.mode&0o077)),'Check the permissions on your owner profile.')
    }
  }
  const publicKey=yield* publicValue()
  if(live){
    const {id:vaultId}=yield* vaultFor(stage,true)
    yield* validateBindings(live,publicKey,false,{name,stage,account,vaultId})
  }
  if(flags.open){
    yield* required(previous,'Run the installer to finish verification first.')
    return yield* openWorkspace(previous!,!!flags.code)
  }
  const target={stage,publicKey,git:false,artifact:release.artifact}
  yield* reconcile(target,false,root)
  if(flags.plan)return
  if(!flags.yes&&(yield* ask('Deploy this version to the account above? [y/N] ')).trim().toLowerCase()!=='y')
    return yield* Console.log('Canceled. No Cloudflare changes applied.')
  const deployed=yield* reconcile(target,true,root)
  const url=deployed?.url??previous
  yield* required(url,'No serving URL returned. Check your workers.dev subdomain.')
  yield* validateOrigin(url!)
  yield* required(!previous||previous===url,'The Worker origin changed. Check the Cloudflare account.')
  yield* Effect.gen(function*(){
    yield* verifyPrivacy(url!)
    const status=yield* admin(url!,'/admin/status')
    yield* required(!status.local&&status.git==='disabled'&&status.bundle===artifact&&(!deployed||status.version===deployed.version),
      'The expected version is not serving yet.')
  }).pipe(Effect.retry({times:14,schedule:Schedule.spaced('2 seconds')}))
  const temp=join(stateDir,'origin-'+randomUUID())
  yield* io(signal=>writeFile(temp,url+'\n',{signal,mode:0o600,flag:'wx'}))
  yield* io(()=>rename(temp,join(stateDir,'origin')))
  yield* Console.log('Verified private access at '+url+'\nBack up '+profile+' privately. Use --open to sign in again.')
  if(!flags['no-open'])yield* openWorkspace(url!,!!flags.code)
})
runCli(Effect.scoped(cli))
