import * as Effect from 'effect/Effect'
import {test} from '@e2e-dev/web'
import {expect} from 'e2e'
import {randomBytes} from 'node:crypto'
import {localServer} from './local-server.ts'
import {githubProvider} from './github-provider.ts'
import {run,step} from './runtime.ts'

test('a button owner can enroll once, then connect GitHub in a personal workspace',({screen})=>run(Effect.scoped(Effect.gen(function*(){
  const {settings}=yield* githubProvider()
  const code=randomBytes(32).toString('hex')
  const server=yield* localServer(undefined,undefined,{...settings,personal:'button',code})
  const {request,origin}=server
  expect((yield* request('auth/setup',{code:settings.vault},false)).status).toBe(401)
  yield* step(()=>screen.navigate(origin))
  yield* step(()=>screen.getByLabel('One-time owner code',{exact:false}).fill(code))
  yield* step(()=>screen.getByRole('button',{name:'Continue',exact:false}).tap())
  yield* step(()=>expect(screen.getByRole('heading',{name:'Welcome to Branchline',exact:false})).toBeVisible())
  yield* step(()=>expect(screen.getByRole('button',{name:'Connect GitHub',exact:false})).toBeVisible())
  yield* step(()=>expect(screen.getByRole('button',{name:'Add a passkey',exact:false})).toBeVisible())
  expect((yield* request('auth/setup',{code},false)).status).toBe(401)
  const methods=yield* request('auth/methods',undefined,false)
  expect(yield* step(()=>methods.json())).toEqual({github:false,setup:'used'})
  expect((yield* request('workspace',undefined,false)).status).toBe(401)
  yield* step(()=>screen.getByRole('link',{name:'CI/CD',exact:true}).tap())
  yield* step(()=>expect(screen.getByRole('heading',{name:'CI/CD',exact:false})).toBeVisible())
  yield* step(()=>expect(screen.getByRole('button',{name:'Set up CI/CD',exact:false})).toHaveCount(0))
}))))
