import {createHash} from 'node:crypto'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import * as Schema from 'effect/Schema'
import {checkArchive,type Archive} from '../shared/model.ts'
import {destination,admin,localURL} from './owner.ts'
import {attempt,io,required,runCli,stateDir} from './runtime.ts'

const args=process.argv.slice(2).filter(a=>a!=='--local')
const digest=(data:Archive)=>createHash('sha256').update(JSON.stringify(data)).digest('hex')
const envelope=Schema.Struct({sha256:Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),data:Schema.Unknown})
const counts=(data:Archive)=>({
  projects:data.projects.length+(data.imported?.projects.length??0),
  runs:data.runs.length+(data.imported?.runs.length??0),discussions:data.threads.length
})
const decode=(value:unknown)=>attempt(()=>checkArchive(value)).pipe(Effect.mapError(()=>Error('Invalid backup format.')))
runCli(Effect.gen(function*(){
  if(!args.length){
    const origin=yield* destination()
    const data=yield* decode(yield* admin(origin,'/admin/export'))
    const directory=stateDir+'/backups'
    const file=directory+'/'+(origin===localURL?'local-':'studio-')+data.savedAt.replace(/[:.]/g,'-')+'.json'
    yield* io(()=>mkdir(directory,{recursive:true,mode:0o700}))
    yield* io(()=>writeFile(file,JSON.stringify({sha256:digest(data),data}),{flag:'wx',mode:0o600}))
    return yield* Console.log('Verified metadata backup saved to '+file,counts(data))
  }
  yield* required(['restore','check'].includes(args[0])&&args.length===2,'Use npm run backup, npm run backup -- check <file> or npm run restore -- <file>.')
  const raw=yield* io(()=>readFile(args[1],'utf8'))
  const backup=yield* attempt(()=>JSON.parse(raw)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(envelope,{onExcessProperty:'error'})),
    Effect.mapError(()=>Error('Invalid backup format.')))
  const data=yield* decode(backup.data)
  yield* required(digest(data)===backup.sha256,'The backup checksum does not match.')
  if(args[0]==='check')return yield* Console.log('Backup verified.',counts(data))
  const origin=yield* destination()
  yield* required(Buffer.byteLength(JSON.stringify(data))<=12*1024*1024,'Backup is over the 12 MiB import limit.')
  yield* Console.log('Restored metadata.',yield* admin(origin,'/admin/restore',data))
}))
