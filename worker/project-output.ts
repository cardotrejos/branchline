import * as S from 'effect/Schema'

const metric=S.is(S.String.check(S.isPattern(
  /^(?:# (?:pass|fail|tests|suites) \d{1,9}|\d{1,9} (?:pass|fail|skip|passed|failed|tests)|TS\d{3,6}|ERR_PNPM_[A-Z0-9_]{1,60})$/
)))

// Output belongs to untrusted project code. Only keep bounded counters, error
// codes and labels supplied by the runner for exact, known failure messages.
// A reported label is diagnostic only. The process exit determines success.
export function projectCommandDetail(cmd:string,result:{ok:boolean;code:number;stdout:string},
    failures?:ReadonlyMap<string,string>){
  const lines=result.stdout.slice(-8192).split(/[\r\n]+/).map(s=>s.trim())
  const metrics=lines.filter(metric).slice(-3)
  if(result.ok)return [cmd,...metrics].join(' · ').slice(0,500)
  const label=failures&&lines.map(line=>failures.get(line)).findLast(Boolean)
  const timedOut=lines.some(line=>/^\^ this test timed out after \d{1,9}ms\.$/.test(line))
  const diagnostic=lines.map(line=>/\berror (TS\d{3,6}):/.exec(line)?.[1]).find(Boolean)
  return ['Command exited with code '+result.code+'. '+cmd.slice(0,340),
    label,timedOut?'Test timeout':undefined,diagnostic,...metrics].filter(Boolean).join(' · ').slice(0,500)
}
