import {mkdir,readFile,readdir,writeFile,lstat} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {payload,type Payload} from '../../shared/pipeline.ts'
import {strict} from '../../shared/model.ts'
import {releaseDigest} from '../artifact.ts'
import {io,required} from '../runtime.ts'

export const maxTransfer=8*1024*1024
export const decodePayload=Effect.fn('ci.decodePayload')(function*(input:unknown){
  const bundle=yield* S.decodeUnknownEffect(payload,strict)(input)
  const names=new Set(bundle.files.map(f=>f.path))
  yield* required(names.size===bundle.files.length&&names.has('dist/index.html')&&
    names.has('.output/worker/index.js')&&names.has('.output/worker/engine.wasm'),
    'Expected a unique set of dashboard and Worker files.')
  yield* required(bundle.files.reduce((size,f)=>size+f.body.length,0)<=maxTransfer&&
    bundle.files.every(f=>Buffer.from(f.body,'base64').toString('base64')===f.body),'Invalid or oversized build output.')
  return bundle
})

export const pack=Effect.fn('ci.pack')(function*(){
  const files:{path:string;body:string}[]=[]
  let size=0
  function visit(folder:string):Effect.Effect<void,Error>{
    return Effect.gen(function*(){
      yield* required((yield* io(()=>lstat(folder))).isDirectory(),'Expected a build directory.')
      for(const e of yield* io(()=>readdir(folder,{withFileTypes:true}))){
        const path=join(folder,e.name)
        if(e.isDirectory())yield* visit(path)
        else{
          yield* required(e.isFile()&&files.length<128,'Unsupported file in the build.')
          size+=(yield* io(()=>lstat(path))).size
          yield* required(size<=maxTransfer,'Build exceeds the transfer budget.')
          files.push({path,body:(yield* io(signal=>readFile(path,{signal}))).toString('base64')})
        }
      }
    })
  }
  yield* visit('dist')
  yield* visit('.output/worker')
  return yield* decodePayload({files,artifact:yield* releaseDigest()})
})

export const unpack=Effect.fn('ci.unpack')(function*(input:Payload){
  const bundle=yield* decodePayload(input)
  // The deployer starts with no dist/ or .output/ tree. Never extract archives,
  // resolve links or let the incoming bundle supply any infrastructure code.
  for(const folder of ['dist','.output'])yield* io(()=>mkdir(folder,{mode:0o700}))
  for(const {path,body} of bundle.files){
    yield* io(()=>mkdir(dirname(path),{recursive:true,mode:0o700}))
    yield* io(signal=>writeFile(path,Buffer.from(body,'base64'),{mode:0o600,flag:'wx',signal}))
  }
  yield* required((yield* releaseDigest())===bundle.artifact,'The received files do not match the verified build.')
})
