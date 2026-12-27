# Contributing

Start from a clean clone with Node.js 24, npm, Git and Chromium. Run the commands in the [README](README.md) before opening a pull request. Please use synthetic repositories and redact account details in screenshots.

## Public upstream

Develop shared CLI, policy and dashboard changes here first. Keep them in commits that a private installation can apply independently of public release packaging. Test the public revision, then port it downstream and record the source commit. Downstream installations retain their own configuration, private integrations and keys. Never merge a private repository's history into this project.

## Development

- Use Effect for TypeScript, including test and infrastructure boundaries. See [AGENTS.md](AGENTS.md).
- Use the project-local Cloudflare CLI. The local preview configuration is in [cloudflare/cloudflare.config.ts](cloudflare/cloudflare.config.ts). Personal mode omits Cloudflare Artifacts. Never bind a development server to a public interface.
- Keep repository, review and scheduling policy in [Blood](blood/). The checked-in Wasm file is sufficient for app development. To change policy, use [Blood 0.0.22](https://github.com/anomalyco/blood/releases/tag/v0.0.22) and wasm-ld. Set BLOOD_WASM_LD if needed, run `npm run blood` and include the regenerated module.
- Keep dashboards private. Do not add broader GitHub permissions to project sync. The runner test fixtures exercise additional workflows in isolation. Personal releases leave hosted builds and Git storage off.

## Preview performance

`npm run verify` and `npm run ci -- run` split browser projects across the three preview lanes. Blood assigns each group using measured durations. A browser-only lane can run two independent projects together. Each project keeps a single worker so tests that share state remain serial. The preview uses at most four simultaneous test workers across the three commands.

Use `npm run preview:check -- --baseline` or `npm run ci -- run --baseline` to reproduce a failure with one browser worker. An explicit `--balanced` selects the default. Every schedule discovers the full inventory first and checks that each case passes exactly once.

After building, run `npm run ci -- benchmark --pairs=5 --json` to compare the one-worker control with the default plan. The benchmark alternates execution order after warm-up. It checks the input fingerprint, bundle digest and browser case IDs before accepting a timing. Compare median wall times. The sum of command durations includes overlapping work.

## Release checklist

1. Run `npm ci`, `npm run check` and `npm run verify`. Rebuild Blood with the pinned toolchain. Run `npm run ci -- run` on stable inputs. Require all six jobs to pass without reuse.
2. Run `npm run release:pack -- <local-run-id>` for that exact artifact. The release task stages only the dashboard, Worker, Wasm and public package metadata. It creates the browser template archive and a separate installer that adds the CLI. The installer pins every indirect dependency from package-lock.json. npm ignores a lockfile inside an installed package, so ranges become exact dependencies and a package that needs a second version is bundled. Packing stops if a range cannot be locked.
3. Test `npx --yes ./.output/release/create-branchline.tgz --check` outside the source installation. Test the template with a clean copy of deploy/, npm ci, npm run build and a local dry run. Compare both archives against the checked bundle. Review all staged files and third-party notices. Exclude operator state, data, logs and personal artifacts.
4. Update release links, the template version and release notes together. Tag the reviewed commit. Publish create-branchline.tgz, studio.tgz and SHA256SUMS from the same build. Verify the public download and the template link. Keep released versions immutable.

For source-based infrastructure maintenance, use `npm run deploy:plan` for preview and `npm run deploy` for the full verified Alchemy release. Use an isolated account and profile. The template has a separate native Workers Builds entry point for the same preverified Worker. Never run deployment commands in a pull request check.
