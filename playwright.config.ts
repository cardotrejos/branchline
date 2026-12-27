import * as Effect from 'effect/Effect'
import {defineConfig} from '@playwright/test'
import {existsSync} from 'node:fs'
export default defineConfig({
  testDir:'./tests',
  testMatch:'**/*.spec.ts',
  // Each project owns a different disposable owner profile. A fresh process
  // keeps its CLI module cache isolated as well as its workerd storage.
  projects:[
    {name:'dashboard',testIgnore:['**/install.spec.ts','**/github.spec.ts','**/sign-in.spec.ts','**/pipeline.spec.ts','**/project-ci.spec.ts']},
    {name:'project-ci',testMatch:'**/project-ci.spec.ts'},
    {name:'pipeline',testMatch:'**/pipeline.spec.ts'},
    {name:'sign-in',testMatch:'**/sign-in.spec.ts'},
    {name:'install',testMatch:'**/install.spec.ts'},
    {name:'github',testMatch:'**/github.spec.ts'}
  ].map(project=>({...project,workers:1})), // Separate projects may overlap. Files sharing a fixture stay serial.
  timeout:40000,
  retries:0,
  workers:1,
  expect:{timeout:6000},
  use:{
    channel:Effect.runSync(Effect.sync(()=>existsSync('/Applications/Google Chrome.app')?'chrome':undefined)),
    viewport:{width:1440,height:900},
    trace:'off',
    screenshot:'off'
  },
  reporter:'line'
})
