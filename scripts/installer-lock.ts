import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import {required} from './runtime.ts'

// npm ignores a lockfile inside an installed package. Exact dependencies and
// bundled packages are the two forms it honors, so derive both from
// package-lock.json. Platform binaries still come from the registry.
const versions=S.Record(S.String,S.String)
const entry=S.Struct({
  version:S.optional(S.String),name:S.optional(S.String),link:S.optional(S.Boolean),optional:S.optional(S.Boolean),
  dependencies:S.optional(versions),optionalDependencies:S.optional(versions),peerDependencies:S.optional(versions),
  peerDependenciesMeta:S.optional(S.Record(S.String,S.Struct({optional:S.optional(S.Boolean)})))
})
export const lockfile=S.Struct({lockfileVersion:S.Literal(3),packages:S.Record(S.String,entry)})
type Lock=typeof lockfile.Type
type Edge={from:string;name:string;spec:string;to:string}

// Packages the bundled CLI imports or starts at run time.
export const runtimePackages=['alchemy','@alchemy.run/cloudflare','cf','@cloudflare/workers-auth','jose','effect','@effect/platform-node']

const top=(name:string)=>'node_modules/'+name
function resolve(packages:Lock['packages'],from:string,name:string){
  for(let folder=from;;folder=folder.slice(0,Math.max(0,folder.lastIndexOf('/node_modules/')))){
    const path=(folder?folder+'/':'')+top(name)
    if(packages[path])return path
    if(!folder)return undefined
  }
}

export const lockInstaller=Effect.fn('installer.lock')(function*({packages}:Lock,runtime:readonly string[]){
  const edges:Edge[]=[],seen=new Set<string>(),queue=runtime.map(top)
  for(let from=queue.pop();from!==undefined;from=queue.pop()){
    if(seen.has(from))continue
    seen.add(from)
    const node=packages[from]
    yield* required(node?.version&&!node.link&&!node.name,'Expected a registry package at '+from+' in package-lock.json.')
    const peers=Object.entries(node.peerDependencies??{}).filter(([name])=>!node.peerDependenciesMeta?.[name]?.optional)
    for(const [name,spec] of [...Object.entries({...node.dependencies,...node.optionalDependencies}),...peers]){
      const to=resolve(packages,from,name)
      if(!to&&node.optionalDependencies?.[name])continue
      yield* required(to,'package-lock.json has no '+name+' for '+from+'.')
      edges.push({from,name,spec,to:to!})
      queue.push(to!)
    }
  }
  const version=(path:string)=>packages[path].version!
  const dependencies:Record<string,string>=Object.fromEntries(runtime.map(name=>[name,version(top(name))]))
  const optionalDependencies:Record<string,string>={}
  const bundled=new Set<string>()
  // An exact requirement cannot move. Every range needs a pin that npm will
  // find first, or a bundled dependent that carries its own nested copy.
  const ranges=edges.filter(edge=>edge.spec!==version(edge.to))
  for(const name of [...new Set(ranges.map(edge=>edge.name))].sort()){
    const wanted=ranges.filter(edge=>edge.name===name)
    const pin=seen.has(top(name))?top(name):wanted[0].to
    if(!dependencies[name])(packages[pin].optional?optionalDependencies:dependencies)[name]=version(pin)
    for(const edge of wanted.filter(edge=>version(edge.to)!==version(pin))){
      const dependent=edge.from.slice(top('').length)
      yield* required(edge.from===top(dependent)&&edge.to.startsWith(edge.from+'/'),
        'Cannot lock '+name+' for '+edge.from+'. Align its versions in package-lock.json.')
      bundled.add(dependent)
    }
  }
  for(const name of bundled)dependencies[name]=version(top(name))
  return {dependencies,optionalDependencies,bundleDependencies:[...bundled].sort()}
})

// npm ci needs a lockfile whose root matches the generated manifest. Keep each
// resolved version, location and integrity hash from the reviewed lockfile.
export const stagingLock=(source:{packages:Record<string,{link?:boolean}>},manifest:Record<string,unknown>)=>({
  name:manifest.name,version:manifest.version,lockfileVersion:3,requires:true,
  packages:Object.fromEntries<unknown>([['',manifest],...Object.entries(source.packages)
    .filter(([path,node])=>path.startsWith(top(''))&&!node.link)])
})
