import * as S from 'effect/Schema'
import {managerCommand,type Discovery} from './project-ci.ts'

export const packageFile=S.Struct({packageManager:S.optional(S.String),scripts:S.optional(S.Record(S.String,S.Unknown))})
export function suggest(dir:string,files:string[],manifest?:typeof packageFile.Type):Discovery{
  const base={directory:dir,scripts:[],install:'',build:'',test:''}
  if(files.includes('package.blood')&&!files.includes('package.json'))return {...base,manager:'Blood',test:'blood test',build:'blood build'}
  if(files.includes('mix.exs')&&!files.includes('package.json'))return {...base,manager:'Elixir',
    install:'mix local.hex --force && mix local.rebar --force && mix deps.get',test:'mix test',build:'mix compile'}
  if(files.includes('go.mod')&&!files.includes('package.json'))return {...base,manager:'Go',install:'go mod download',test:'go test ./...',build:'go build ./...'}
  if(!files.includes('package.json')){
    if(files.includes('pyproject.toml')||files.includes('requirements.txt')||files.includes('setup.py')){
      const deps=files.includes('requirements.txt')?'-r requirements.txt':'.'
      return {...base,manager:'Python',install:'python3 -m venv .venv && .venv/bin/python -m pip install '+deps+' pytest',
        test:'.venv/bin/python -m pytest',build:".venv/bin/python -m compileall -q -x '^\\./[.]venv/' ."}
    }
    if(files.includes('Makefile'))return {...base,manager:'Make',test:'make test',build:'make'}
    if(files.includes('index.html'))return {...base,manager:'html',test:'test -s index.html',
      build:'mkdir -p dist && cp index.html dist/'}
    return {...base,manager:'custom'}
  }
  const declared=manifest?.packageManager?.split('@')[0]
  const manager=declared==='pnpm'||declared==='yarn'||declared==='bun'||declared==='npm'?declared:
    files.includes('pnpm-lock.yaml')?'pnpm':files.includes('yarn.lock')?'yarn':
    files.includes('bun.lock')||files.includes('bun.lockb')?'bun':'npm'
  const scripts=Object.entries(manifest?.scripts??{}).filter(([name,body])=>typeof body==='string'&&
    !!body.trim()&&/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,55}$/.test(name)&&!/no test specified/i.test(body)).map(([name])=>name)
  const runner=managerCommand(manager)
  const locked=manager==='npm'?files.includes('package-lock.json')||files.includes('npm-shrinkwrap.json'):
    manager==='pnpm'?files.includes('pnpm-lock.yaml'):manager==='yarn'?files.includes('yarn.lock'):
    files.includes('bun.lock')||files.includes('bun.lockb')
  const install=runner+(locked?manager==='npm'?' ci':manager==='yarn'&&declared&&
    !manifest?.packageManager?.startsWith('yarn@1.')?' install --immutable':' install --frozen-lockfile':' install')
  const run=(options:string[])=>{
    const name=options.find(name=>scripts.includes(name))
    return name?runner+' run '+name:''
  }
  // Display only script names. Script bodies, dependency lists and checkout
  // credentials never cross into the browser or a stored run.
  return {manager,scripts:scripts.slice(0,40),install,test:run(['test:ci','test','check','typecheck','lint']),
    build:run(['build:ci','build','build:prod','compile']),directory:dir}
}
