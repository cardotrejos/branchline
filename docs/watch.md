# Watch a GitHub pull request

Run Branchline locally to wait for a review, check result, merge or change. Watching a PR doesn't need a Cloudflare deployment. It uses your personal GitHub credentials and leaves the dashboard, GitHub App, webhooks and repository untouched.

## Start a watch

Use Node.js 24 and authenticate with `gh auth login` for github.com. Alternatively, set a personal user token in `GH_TOKEN` or `GITHUB_TOKEN` through a credential manager. Environment variables take precedence in that order. Don't pass tokens on the command line.

```sh
npm install --global https://github.com/cardotrejos/branchline/releases/download/v0.2.0/create-branchline.tgz
branchline watch PR-123 --until checks --timeout 15m --json
branchline watch OWNER/REPO#123 --until review
branchline watch https://github.com/OWNER/REPO/pull/123 --follow
```

From a source checkout, use `npm run --silent watch -- 123 -R OWNER/REPO --json`. The short forms `123` and `PR-123` use the GitHub repository at the current Git checkout's `origin` unless you pass `--repo OWNER/REPO` or `-R OWNER/REPO`.

Watch checks the authenticated user and base repository owner before subscribing. It supports repositories owned by that personal account on GitHub.com. Organization repositories, installation tokens and the automatic Actions job token aren't supported. Use read access to pull requests and metadata. Watching checks or all changes also needs read access to Checks and Commit statuses.

## Agent contract

| Option | When the command returns |
| --- | --- |
| `--until change` (default) | Head, draft, conflict, state, submitted reviews or check results differ from the initial snapshot. |
| `--until checks` | At least one check run or commit status exists and every observed result on the current head has settled. Existing completed results count. |
| `--until review` | A new submitted review appears after the initial snapshot. Review comments can count as reviews. |
| `--until approval` | A new approval appears on the current head. This doesn't establish branch protection or merge eligibility. |
| `--until merged` | GitHub reports that the PR has merged. An already merged PR returns immediately. |
| `--follow` | Prints the initial state and each observed change until interrupted or timed out. Use it separately from `--until`. |

Use `--json` to get one JSON object per result on stdout. Diagnostics go to stderr. Fields include `repo`, `number`, `head`, `state`, `source` (initial, stream or poll), `changed`, `checks`, `review` and `exitCode`. An omitted query yields a null summary. Follow records have a null exit code. An error or a timeout can end a watch without a result.

| Exit | Meaning |
| --- | --- |
| 0 | Goal met. For checks, skipped and neutral results are non-failing. |
| 1 | Invalid input, access failure or provider error. |
| 2 | Completed CI includes a failure or cancellation. |
| 3 | PR closed before meeting the requested goal. |
| 8 | Deadline reached. |

The default deadline is 30 minutes. Set `--timeout` from 1 second to 24 hours. Durations accept seconds, `s`, `m` and `h`. A checks result describes the observed runs on that SHA. Additional jobs can still appear later. Use the reported head when deciding whether a result is still relevant.

## Delivery and recovery

Branchline reads the initial state, subscribes through [GitHub Event Streams](https://docs.github.com/en/integrations/how-tos/using-github-event-streams), then refreshes after connecting, on events and after reconnecting. Stream messages trigger reads. Repeated hints with unchanged state produce no output. During quiet periods a heartbeat triggers a refresh roughly every two minutes to catch legacy commit statuses. Short-lived changes between observations may be missed.

If the preview is unavailable, Branchline automatically switches to REST. Use `--poll` to bypass subscriptions entirely and `--interval 45s` to change the polling period (default 30 seconds, range 10 seconds to 1 hour). GitHub rate limits still apply. An authentication failure or a denied repository read stops the watch.

The only remote writes are to GitHub's event subscription API. On normal exit, interruption or timeout, the CLI closes its stream and attempts to delete only a subscription it created. It leaves reused subscriptions alone. If the process is killed abruptly, GitHub expires subscriptions automatically after 24 hours.
