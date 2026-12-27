#!/usr/bin/env node
import * as Effect from 'effect/Effect'
import * as Console from 'effect/Console'
import {runCli} from './runtime.ts'
import {watchCli} from './watch.ts'

const [command,...args]=process.argv.slice(2)
runCli(Effect.gen(function*(){
  if(command==='watch')return yield* watchCli(args,new URL('../shared/engine.wasm',import.meta.url))
  if(!command||command==='--help'||command==='-h')return yield* Console.log('Usage: branchline watch <PR> [options] · branchline watch --help')
  return yield* Effect.fail(Error('Unknown command. Run branchline --help.'))
}))
