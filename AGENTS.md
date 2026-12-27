# Branchline engineering conventions

- Use Effect in every TypeScript module, including tests and infrastructure. Compose work with `Effect.gen`, `Effect.fn` and typed failures. Use Effect Schema for new wire formats. Keep pure transformations pure.
- Lift Promise-based APIs at their boundaries. Keep Effect runtimes in the existing CLI, Worker, browser and test adapters. Use scoped finalizers for owned resources and propagate interruption to I/O.
- Keep dependency selection, retries, repository policy and PR decisions in Blood. Rebuild the shared WebAssembly module with `npm run blood` after a policy change.
- Run `npm run check` and `npm run verify` before shipping. Use `npm run deploy:plan` for infrastructure previews and `npm run deploy` for a verified Alchemy release. Use the project-local `cf` CLI for emulation and operator authentication. Cloudflare configuration lives in `cloudflare/cloudflare.config.ts`.
- Keep owner credentials, provider state, metadata exports and private captures outside source control. Preserve the authenticated workspace, original Studio namespace and owned-project read-only scope.

## Public upstream

- Develop and verify every shared change in https://github.com/cardotrejos/branchline first. Keep shared commits separate from distribution-only changes. Port the tested public commit to private installations, record the upstream revision and verify the downstream result before deployment.
- Keep private integrations and operational configuration downstream. Never publish private history, credentials, captures, provider state or deployment settings. If a shared fix is needed downstream, implement it upstream first.
