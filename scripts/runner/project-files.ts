import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat,mkdir,open,readdir,writeFile} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {strict} from '../../shared/model.ts'
import {assetName,projectPayload,maxArtifactBytes,recipe,type ProjectPayload,type Recipe} from '../../shared/project-ci.ts'
import {io,required} from '../runtime.ts'

type Files=ProjectPayload['files']
export function fileDigest(mode:Recipe['deploy'],files:Files){
  const hash=createHash('sha256').update(mode+'\0')
  for(const {path,body} of files)hash.update(path+'\0'+body+'\0')
  return hash.digest('hex')
}

// The release container treats even the builder's file list as untrusted.
// A deterministic wire encoding binds every served path and byte to the gate.
export const validateOutput=Effect.fn('ci.validateOutput')(function*(mode:Recipe['deploy'],raw:unknown){
  const bundle=yield* S.decodeUnknownEffect(projectPayload,strict)(raw)
  const {files,artifact}=bundle
  let total=0
  for(const [i,f] of files.entries()){
    const data=Buffer.from(f.body,'base64')
    total+=data.byteLength
    yield* required(total<=maxArtifactBytes&&data.toString('base64')===f.body&&(!i||files[i-1].path<f.path),
      'Invalid, duplicate or oversized artifact.')
  }
  yield* required(mode==='static'?files.some(f=>f.path==='index.html'&&f.body.length>0):
    mode==='worker'&&files.length===1&&files[0].path==='main.js'&&files[0].body.length>0,
    'Expected a static site with index.html or one bundled Worker module.')
  yield* required(artifact===fileDigest(mode,files),'The sealed artifact changed.')
  return bundle
})

export const collectOutput=Effect.fn('ci.collectOutput')(function*(root:string,input:Recipe){
  const plan=yield* S.decodeUnknownEffect(recipe,strict)(input)
  yield* required(plan.deploy!=='off','Select a deployable output.')
  const files:{path:string;body:string}[]=[]
  let size=0,visited=0
  const add=Effect.fn('ci.addFile')(function*(path:string,name:string){
    yield* required(S.is(assetName)(name)&&files.length<256,'Unsupported artifact path or too many files.')
    const file=yield* Effect.acquireRelease(
      io(()=>open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)),
      f=>io(()=>f.close()).pipe(Effect.ignore))
    const stat=yield* io(()=>file.stat())
    yield* required(stat.isFile()&&stat.nlink===1&&size+stat.size<=maxArtifactBytes,'Only small regular files can be published.')
    const bytes=Buffer.alloc(stat.size)
    let offset=0
    while(offset<bytes.length){
      const read=yield* io(()=>file.read(bytes,offset,bytes.length-offset,offset))
      yield* required(!!read.bytesRead,'An output changed while packaging.')
      offset+=read.bytesRead
    }
    size+=bytes.length
    files.push({path:name,body:bytes.toString('base64')})
  },Effect.scoped)
  const segments=[plan.directory,plan.output].filter(Boolean).join('/').split('/')
  const leaf=segments.pop()!
  let parent=root
  for(const part of segments){
    parent=join(parent,part)
    yield* required((yield* io(()=>lstat(parent))).isDirectory(),'Output cannot traverse symbolic links.')
  }
  function visit(folder:string,name:string):Effect.Effect<void,Error>{
    return Effect.gen(function*(){
      yield* required(++visited<=512&&name.length<=240&&(yield* io(()=>lstat(folder))).isDirectory(),
        'Expected a small directory without symbolic links.')
      for(const entry of yield* io(()=>readdir(folder,{withFileTypes:true}))){
        const next=join(folder,entry.name),key=name+entry.name
        if(entry.isDirectory())yield* visit(next,key+'/')
        else{
          yield* required(entry.isFile(),'Only regular files can be published.')
          yield* add(next,key)
        }
      }
    })
  }
  const path=join(parent,leaf)
  if(plan.deploy==='worker')yield* add(path,'main.js')
  else yield* visit(path,'')
  files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)
  return yield* validateOutput(plan.deploy,{files,artifact:fileDigest(plan.deploy,files)})
})

export const siteModule='export default { fetch(request, env) { return env.ASSETS.fetch(request) } }'
export const prepareOutput=Effect.fn('ci.prepareOutput')(function*(plan:Recipe,bundle:ProjectPayload,dest:string){
  const {files}=yield* validateOutput(plan.deploy,bundle)
  if(plan.deploy==='worker'){
    const bytes=Buffer.from(files[0].body,'base64')
    const text=bytes.toString('utf8')
    yield* required(Buffer.from(text).equals(bytes)&&!!text.trim(),'Expected a prebundled UTF-8 Worker module.')
    return text
  }
  // Write only into a freshly created directory outside the tool installation.
  yield* io(()=>mkdir(dest,{mode:0o700}))
  for(const file of files){
    const path=join(dest,file.path)
    yield* io(()=>mkdir(dirname(path),{recursive:true,mode:0o700}))
    yield* io(()=>writeFile(path,Buffer.from(file.body,'base64'),{flag:'wx',mode:0o600}))
  }
  return siteModule
})
