# Branchline

Find a failing check, the pull request it belongs to and the latest deployment across your GitHub projects. Branchline runs in your Cloudflare account and keeps refreshing while your laptop is off.

[Guía en español](docs/es.md) · [Installation and recovery](docs/install.md) · [Contributing](CONTRIBUTING.md) · [MIT](LICENSE)

## Watch a pull request from a terminal or agent

Use Node.js 24 and a personal GitHub sign-in with `gh auth login` or `GH_TOKEN`. This local command runs independently of Cloudflare.

```sh
npx https://github.com/cardotrejos/branchline/releases/download/v0.2.0/create-branchline.tgz watch OWNER/REPO#123 --until checks --json
```

After a [global installation](docs/watch.md), run `branchline watch PR-123` from a GitHub checkout. GitHub Event Streams delivers change notifications when available. Branchline automatically switches to REST if your account lacks preview access. [Watch goals, exit codes and agent examples](docs/watch.md)

## Install

Choose one path per workspace. Both ship the same dashboard, Worker and compiled Blood policy. You need a personal GitHub account with repositories you own and a Cloudflare account with Workers and a workers.dev subdomain.

### From a terminal

Use Node.js 24 and npm. No Git clone, Blood compiler, browser test tools or global Cloudflare CLI required.

```sh
npx https://github.com/cardotrejos/branchline/releases/download/v0.2.0/create-branchline.tgz
```

Approve Cloudflare sign-in, select your account and review the plan before confirming. The installer uses Alchemy to create **branchline-oss**. It checks private access and opens your browser. Back up the account folder under `~/.branchline-oss/` securely.

Append `--check` to verify the package offline after download, `--plan` to preview changes, or `--open --code` to get a one-time code on a machine without a desktop. [Release files and checksums](https://github.com/cardotrejos/branchline/releases/tag/v0.2.0)

### From your browser

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cardotrejos/branchline/tree/main/deploy)

1. Choose a new Worker, such as **branchline-personal**. Cloudflare copies the [standalone template](deploy/) to your GitHub account. Keep the copy private and leave the build and deploy commands unchanged.
2. Generate **two different random values** with a password manager. Use 32–128 letters and digits each. Enter them as Worker secrets in Cloudflare and save them securely.
   - `BRANCHLINE_OWNER_CODE` opens your first session once.
   - `BRANCHLINE_VAULT_SECRET` protects the GitHub App keys. Keep it unchanged. Never paste it into Branchline.
3. Open the deployed Worker and enter your owner code. If the wizard did not prompt for secrets, add them as **Secrets** in the Worker's **Settings → Variables and Secrets** and deploy the new configuration.

## Connect your repositories

1. Add a **passkey** in Settings before signing out.
2. Under **Project sync**, enter your personal GitHub username and select **Connect GitHub**. Create the private GitHub App, choose **Only select repositories** and install it on projects you own.
3. Open **Overview** after the first sync. Optionally enable **GitHub sign-in** under **Workspace access**. This second private App verifies identity only. Leave it uninstalled and verify sign-in.

The dashboard reads metadata, pull requests, issues, workflow results, checks, statuses and deployments. It requests neither repository contents nor write access. It leaves GitHub Actions in place. Organization-owned repositories, hosted runners and Git hosting are outside this personal release.

## Where data lives

The Worker serves the UI and receives signed webhooks. One SQLite-backed Durable Object holds your private workspace. The public URL serves the sign-in screen. Workspace data requires authentication. Titles and job names may contain sensitive information. Anyone with administrative access to your Cloudflare account or deployment pipeline should be trusted accordingly.

Cloudflare quotas, billing and GitHub API limits apply. Check [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) for your account. [Update, recover or remove an installation](docs/install.md).

## Develop locally

```sh
npm ci
npx --no-install e2e-web install chromium
npm run check
npm run verify
npm run dev
```

The loopback dev server skips sign-in. Keep it private. The test suite uses synthetic projects and disposable storage. See [CONTRIBUTING.md](CONTRIBUTING.md) for policy changes and packaging.

Branchline is available under the [MIT License](LICENSE). Third-party components retain [their licenses](public/THIRD-PARTY-NOTICES.txt), including the separate [font notices](public/fonts/) and [GitHub mark notice](public/github.LICENSE.txt).
