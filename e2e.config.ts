import * as Effect from 'effect/Effect'
import {defineConfig} from 'e2e'
import {web} from '@e2e-dev/web'
import {browserProjects} from './shared/model.ts'

// The worker for each file starts a disposable workerd on a free loopback
// port. Its tests navigate to that absolute origin after the fixture is ready.
const targets=Effect.runSync(Effect.sync(()=>browserProjects.map(name=>({
  name,
  tests:name==='dashboard'
    ?['tests/**/*.spec.ts',...browserProjects.filter(p=>p!==name).map(p=>'!tests/'+p+'.spec.ts')]
    :['tests/'+name+'.spec.ts'],
  fullyParallel:false,
  engine:web({app:{url:'http://127.0.0.1'},viewport:{width:1440,height:900}})
}))))

export default defineConfig({
  telemetry:false,
  tests:['tests/**/*.spec.ts'],targets,workers:1,retries:0,timeout:40000,
  actionTimeout:12000,expect:{timeout:6000},trace:'off',reporters:['line']
})
