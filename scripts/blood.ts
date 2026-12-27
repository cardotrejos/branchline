import {access,chmod,readFile,rename,rm} from 'node:fs/promises'
import {resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import {attempt,childExit,io,required,runCli} from './runtime.ts'

const exists=(path:string)=>io(()=>access(path)).pipe(Effect.isSuccess)
const output='.tools-ci-'+randomUUID()+'.wasm'
runCli(Effect.gen(function*(){
  const tool=(yield* exists('.tools/blood/blood'))?resolve('.tools/blood/blood'):'blood'
  const lld=resolve('.tools/lld@22/22.1.8')
  const env={...process.env}
  if(process.platform==='darwin'&&!env.BLOOD_WASM_LD&&(yield* exists(lld+'/bin/wasm-ld'))){
    env.BLOOD_WASM_LD=lld+'/bin/wasm-ld'
    env.DYLD_LIBRARY_PATH=lld+'/lib:/opt/homebrew/opt/llvm@22/lib:/opt/homebrew/opt/zstd/lib'
  }
  const build=['build','--target','wasm32-unknown-unknown','--emit','cdylib','--opt','s','-o','../'+output]
  for(const args of [['test'],['check'],['lint'],build]){
    const result=yield* childExit(tool,args,{cwd:'blood',env})
    yield* required(result.code===0,'Blood '+args[0]+' failed.')
  }
  const bytes=yield* io(()=>readFile(output))
  const compiled=yield* attempt(()=>new WebAssembly.Module(bytes))
  const exports=new WebAssembly.Instance(compiled).exports
  yield* required(!WebAssembly.Module.imports(compiled).length&&['branchline','advance','receive','reconcile','github_event','github_retry','github_checks', 'github_watch','github_focus','release','receipt_delay','rollout_delay','project_ci','project_supersede','approval','manifest_reuse', 'candidate', 'preview_lane', 'capacity'].every(name=>typeof exports[name]==='function'),
    'The Blood policy and scheduler must expose their ABI and require no host imports.')
  yield* io(()=>chmod(output,0o644))
  yield* io(()=>rename(output,'shared/engine.wasm'))
  yield* Console.log('Blood engine built ('+bytes.byteLength+' bytes).')
}).pipe(Effect.ensuring(io(()=>rm(output,{force:true})).pipe(Effect.ignore))))
