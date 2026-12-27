import {createHash} from 'node:crypto'
import {readFile,readdir} from 'node:fs/promises'
import {join} from 'node:path'
import * as Effect from 'effect/Effect'
import {io,missing} from './runtime.ts'

// Paths and bytes are significant. File metadata never enters a release ID.
export const assetDigest=Effect.fn('ci.assetDigest')(function*(root='dist'){
  const hash=createHash('sha256')
  let found=false
  function walk(folder:string):Effect.Effect<void,Error>{
    return Effect.gen(function*(){
      const entries=yield* io(()=>readdir(join(root,folder),{withFileTypes:true}))
      entries.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)
      for(const entry of entries){
        const relative=join(folder,entry.name)
        if(entry.isDirectory())yield* walk(relative)
        else if(entry.isFile()){
          found=true
          hash.update(relative+'\0')
          hash.update(createHash('sha256').update(yield* io(()=>readFile(join(root,relative)))).digest())
        }else return yield* Effect.fail(Error('Unsupported asset in build output.'))
      }
    })
  }
  return yield* walk('').pipe(Effect.map(()=>found?hash.digest('hex'):undefined),
    Effect.catchIf(missing,()=>Effect.succeed(undefined)))
})

export const releaseDigest=Effect.fn('ci.releaseDigest')(function*(root='.'){
  const [web,worker]=yield* Effect.all([assetDigest(join(root,'dist')),assetDigest(join(root,'.output/worker'))],{concurrency:2})
  return web&&worker?createHash('sha256').update(web+worker).digest('hex'):undefined
})
