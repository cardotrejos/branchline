import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import {readFile} from 'node:fs/promises'
import ts from 'typescript'
import {capture,io,missing,required} from './runtime.ts'

// Runtime entry points are an explicit boundary. Everything inside composes
// Effect values and lets the caller own interruption and resource lifetime.
const runners=new Map([
  ['scripts/runtime.ts',new Set(['runMain'])],
  ['src/runtime.ts',new Set(['runCallback','runSync'])],
  ['worker/runtime.ts',new Set(['runPromise'])],
  ['playwright.config.ts',new Set(['runSync'])],
  ['tests/runtime.ts',new Set(['runPromise','runMain'])]
])
const bridges=new Set(['io','browser','rpc','tryPromise','promise','step'])
function wrapped(node:ts.Node){
  for(let parent=node.parent;parent;parent=parent.parent){
    if(!ts.isCallExpression(parent))continue
    const called=parent.expression
    if(bridges.has(ts.isPropertyAccessExpression(called)?called.name.text:called.getText()))return true
  }
  return false
}

export function inspectSource(path:string,source:string){
  const file=ts.createSourceFile(path,source,ts.ScriptTarget.Latest,true)
  const issues:string[]=[]
  const effectNames=new Set<string>()
  let imports=false
  function report(node:ts.Node,reason:string){
    const {line}=file.getLineAndCharacterOfPosition(node.getStart(file))
    issues.push(path+':'+(line+1)+' '+reason)
  }
  function visit(node:ts.Node){
    if(ts.isImportDeclaration(node)&&ts.isStringLiteral(node.moduleSpecifier)){
      const name=node.moduleSpecifier.text
      const bindings=node.importClause?.namedBindings
      if((name==='effect'||name.startsWith('effect/'))&&bindings){
        imports=true
        if(name==='effect/Effect'&&ts.isNamespaceImport(bindings))effectNames.add(bindings.name.text)
        if(ts.isNamedImports(bindings))for(const symbol of bindings.elements){
          const original=(symbol.propertyName??symbol.name).text
          if(original==='Effect')effectNames.add(symbol.name.text)
          if(/^run(?:Sync|Promise|Fork|Callback)/.test(original))report(node,'Use the shared Effect runtime.')
        }
      }
      if(name==='node:timers/promises')report(node,'Use Effect.sleep or a Schedule.')
    }
    if(node.kind===ts.SyntaxKind.AsyncKeyword||ts.isAwaitExpression(node))
      report(node,'Compose with Effect.gen or Effect.fn instead of async/await.')
    if(ts.isNewExpression(node)&&node.expression.getText()==='Promise')
      report(node,'Use Effect.callback for callback APIs.')
    if(ts.isCallExpression(node)){
      const callee=node.expression
      const member=ts.isPropertyAccessExpression(callee)
      const name=member?callee.name.text:callee.getText()
      const receiver=member?callee.expression.getText():''
      if(receiver==='Promise'||name==='then'||name==='finally'||(name==='catch'&&!effectNames.has(receiver)))
        report(node,'Use Effect combinators for sequencing and errors.')
      if(['setInterval','setTimeout'].includes(name))report(node,'Use Effect.sleep, delay or Schedule.')
      if(name==='fetch'&&!wrapped(node))report(node,'Lift fetch into an interruptible Effect adapter.')
      if(/^run(?:Sync|Promise|Fork|Callback|Main)/.test(name)&&!runners.get(path)?.has(name))
        report(node,'Run Effect only at an approved application or test boundary.')
    }
    ts.forEachChild(node,visit)
  }
  visit(file)
  if(!imports)issues.push(path+' must use Effect or an Effect module such as Schema, Array or Order.')
  return issues
}

export const checkEffects=Effect.gen(function*(){
  const paths=(yield* capture('git',['ls-files','-z','--cached','--others','--exclude-standard']))
    .split('\0').filter(p=>/\.[mc]?[jt]sx?$/.test(p)&&!/\.d\.[mc]?ts$/.test(p))
  const results=yield* Effect.forEach(paths,path=>io(()=>readFile(path,'utf8')).pipe(
    Effect.map(content=>inspectSource(path,content)),
    Effect.catchIf(missing,()=>Effect.succeed([] as string[]))),{concurrency:8})
  const errors=results.flat()
  yield* required(!errors.length,errors.join('\n'))
  yield* Console.log('Effect policy passed across '+paths.length+' source files.')
})
