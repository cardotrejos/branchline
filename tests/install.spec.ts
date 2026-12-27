import * as Effect from 'effect/Effect'
import {expect,test} from '@playwright/test'
import {randomBytes} from 'node:crypto'
import {localServer} from './local-server.ts'
import {githubProvider} from './github-provider.ts'
import {run,step} from './runtime.ts'

test('a button owner can enroll once, then connect GitHub in a personal workspace',({page})=>run(Effect.scoped(Effect.gen(function*(){
  const {settings}=yield* githubProvider()
  const code=randomBytes(32).toString('hex')
  const server=yield* localServer(undefined,undefined,{...settings,personal:'button',code})
  const {request,origin}=server
  expect((yield* request('auth/setup',{code:settings.vault},false)).status).toBe(401)
  yield* step(()=>page.goto(origin))
  yield* step(()=>page.getByLabel('One-time owner code').fill(code))
  yield* step(()=>page.getByRole('button',{name:'Continue'}).click())
  yield* step(()=>expect(page.getByRole('heading',{name:'Welcome to Branchline'})).toBeVisible())
  yield* step(()=>expect(page.getByRole('button',{name:'Connect GitHub'})).toBeVisible())
  yield* step(()=>expect(page.getByRole('button',{name:'Add a passkey'})).toBeVisible())
  expect((yield* request('auth/setup',{code},false)).status).toBe(401)
  const methods=yield* request('auth/methods',undefined,false)
  expect(yield* step(()=>methods.json())).toEqual({github:false,setup:'used'})
  expect((yield* request('workspace',undefined,false)).status).toBe(401)
  yield* step(()=>page.getByRole('link',{name:'CI/CD',exact:true}).click())
  yield* step(()=>expect(page.getByRole('heading',{name:'CI/CD'})).toBeVisible())
  yield* step(()=>expect(page.getByRole('button',{name:'Set up CI/CD'})).toHaveCount(0))
}))))
