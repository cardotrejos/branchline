import * as Match from 'effect/Match'
import type {Outcome,Project,Run,Pull,Issue,Deployment} from './model'

export function outcomeOf(input: string | null | undefined): Outcome {
  return Match.value(input?.toLowerCase()).pipe(
    Match.when('success',()=> 'passed' as const),
    Match.whenOr('failure','timed_out','error','action_required','startup_failure',()=> 'failed' as const),
    Match.whenOr('in_progress','inprogress',()=> 'running' as const),
    Match.whenOr('expected','waiting','queued','pending','requested',()=> 'queued' as const),
    Match.whenOr('cancelled','canceled','inactive','abandoned',()=> 'canceled' as const),
    Match.whenOr('skipped','neutral','stale',()=> 'skipped' as const),
    Match.orElse(()=> 'unknown' as const)
  )
}

export const repoUrl = (p: Project) => "https://github.com/" + encodeURIComponent(p.owner) + "/" + encodeURIComponent(p.name)
export const runUrl = (p: Project, run: Run) => repoUrl(p) + "/actions/runs/" + run.id.replace("run-", "") + (run.attempt > 1 ? "/attempts/" + run.attempt : "")
export const prUrl = (p: Project, pr: Pull) => repoUrl(p) + "/pull/" + pr.number
export const issueUrl = (p: Project, issue: Issue) => repoUrl(p) + "/issues/" + issue.number
export const deploymentUrl = (p: Project, deployment: Deployment) => repoUrl(p) + "/deployments/" + encodeURIComponent(deployment.environment)
