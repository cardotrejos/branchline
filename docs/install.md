# Operating a personal installation

[Install from the README](../README.md) · [Español](es.md)

The two paths use independent Workers, SQLite namespaces and credentials. Pick one per installation. Never reuse another project's Worker name. Neither path needs a GitHub personal access token. The GitHub integration supports a personal account and repositories owned by that account. Access to an organization does not grant access to this dashboard.

## Terminal installation

Use Node.js 24 with npm on macOS or Linux. The installer runs the packaged Cloudflare CLI and uses its selected OAuth profile. You can choose an account interactively or append `--account <32-character ID>`. The installer also accepts an explicit Cloudflare API token and account ID from the environment. Keep these in a trusted credential manager. Unset existing BRANCHLINE_HOME, BRANCHLINE_ORIGIN and BRANCHLINE_GITHUB_VAULT_KEY overrides.

| Option | Action |
| --- | --- |
| `--check` | Verify packaged UI and Worker files locally. |
| `--plan` | Authenticate, initialize the local profile and show the Alchemy plan. |
| `--yes --no-open` | Skip the confirmation prompt and browser in a trusted environment. |
| `--open` | Reopen the verified workspace without updating. |
| `--open --code` | Print a single-use code in a terminal for two minutes. |

To update, run the new version's release command from the same machine with the original profile. Validate the account and Worker before confirming. Do not run an update concurrently with another installer. If interrupted, check whether an installer is still running before removing an empty stale `.installing` directory in that account's profile.

Back up the complete `~/.branchline-oss/<account>/` directory encrypted. It contains the owner signing key, vault key, origin and private Alchemy state. The profile authorizes administrative operations. Restore it to the same location on a trusted computer. A missing key does not grant access to an existing Worker. A profile backup contains no SQLite data.

## Browser installation

Cloudflare copies the self-contained [deploy directory](../deploy/) into a new repository. Give Workers Builds access to this copy. Its build runs `npm run build`, then its production deploy runs `npm run deploy`. Keep the copy private, limit write access, protect its default branch and disable preview builds before accepting outside contributions. Treat access to this repository as deployment access.

The two values from the README are runtime Worker secrets. Do not use build variables, check them into Git or paste them into an issue. A used owner code cannot be reused. To recover, set a new, unique BRANCHLINE_OWNER_CODE under **Settings → Variables and Secrets** and deploy the change. Register a passkey once you are signed in. Keep BRANCHLINE_VAULT_SECRET unchanged across builds. Losing it prevents the existing Apps from opening their encrypted credentials.

For an update, compare the new release's deploy directory with the root of your copy. Keep the existing Worker name, secret bindings and SQLite migration history. Review any new migrations. Update the runtime archive and its checksum together, review changes to the scripts and lockfile, then merge to your protected production branch. Check the same URL, passkey, project count and latest sync after deployment. Updates are manual. Do not run the button again to update an existing installation.

## Passkeys and sessions

**Settings → Workspace access** lists each passkey with the date it was added and last used. Adding or removing one requires a sign-in within the last 10 minutes. After that, verify with a passkey, GitHub or a one-time code. A browser installation accepts a new BRANCHLINE_OWNER_CODE instead of a one-time code.

You cannot remove your only passkey until you have added another one or signed in with GitHub at least once. If you lose a device, remove its passkey and select **Sign out other sessions**. Removing a passkey does not end sessions it already started.

## Troubleshooting and removal

- **Setup screen missing** — Check that the Worker secrets differ, are random and contain 32–128 printable ASCII characters with no spaces. Use letters and digits for compatibility. Set them on the deployed Worker.
- **No projects** — Confirm your personal GitHub login, App installation and repository selection under **Settings → Project sync**. Use **Check installation** or **Full sync**. Provider rate limits can delay the first import.
- **Worker unavailable** — Check workers.dev, Cloudflare limits and the last successful deployment. After a failed update, restore the last compatible release with the same keys and namespace. Reverting code does not revert data.
- **Remove** — Uninstall the private sync App from GitHub, revoke any sign-in authorization and delete the private Apps you created for this installation. Disconnect its Workers Builds integration if present. Confirm the exact account, Worker and storage before deleting anything. Deleting the Worker and its Durable Object storage can permanently erase the dashboard. Remove private profile backups and the template copy only after you have finished recovery or removal.

Branchline stores selected project metadata in your Worker. Signed webhooks can contain additional fields in transit. The sync App does not request repository contents. The dashboard is intended for one owner. Avoid sensitive data in job and issue titles.
