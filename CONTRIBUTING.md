# Contributing to Stackwick

Use Node.js `24.18.0` from `.node-version` and Bun `1.3.14` from `package.json`. See the [local setup and check commands](README.md#run-locally). Wrangler and the other project packages are pinned in the lockfile.

## Manual Cloudflare target

1. Run `bun run wrangler whoami` to identify the signed-in Cloudflare account. For a user with multiple accounts, set `CLOUDFLARE_ACCOUNT_ID` to the intended account in your shell.
2. Run `bun run wrangler d1 list` under that account and confirm the intended database name and ID. Copy `wrangler.jsonc` to the gitignored `wrangler.local.jsonc`, then set the `DB` binding's `database_name` and `database_id` in the copy.
3. Set the required pepper before deploying: `bun run wrangler secret put PASSWORD_PEPPER --config wrangler.local.jsonc`. Any non-empty value is accepted, but a stable random value from `openssl rand -base64 32` is strongly recommended. Changes to the pepper invalidate existing peppered password verifiers.
4. Run `bun run build:dashboard` to build the dashboard assets. To deploy to that remote target explicitly, run `bun run wrangler d1 migrations apply DB --remote --config wrangler.local.jsonc`, and finally `bun run wrangler deploy --config wrangler.local.jsonc`. Check `/ready` and `/_/` on the returned Worker URL.

Cloudflare Workers Builds uses the `deploy` script with the configuration provisioned by the button. The local development, check, and dry-run build commands use local resources.

## Working on a change

1. Read the relevant [contracts](docs/contracts.md) and state expected behavior in the PR.
2. Add a behavior test where possible. Capture its expected failure before the change and its pass after the change.
3. Keep unrelated restructuring out of the diff. Update affected docs and release notes alongside behavior changes.
4. Include exact check commands and results, deployment or migration impact, and anything not verified. Request independent review for sensitive changes.
5. Commit each coherent, verified change separately. Review the staged diff and use a short imperative title with a prefix such as `feat:`, `fix:`, `test:`, or `docs:`. Agents follow the same workflow and report the commit hashes in their handoff.

## Test at the right boundary

| Boundary | Required evidence once tooling exists |
| --- | --- |
| Pure schema validation, compilation, and authorization decisions | Focused unit tests with invalid as well as valid inputs |
| HTTP, authentication, and persistence | Worker integration tests against locally simulated D1 using committed bootstrap migrations; don't mock D1 for a transaction test |
| Cloudflare provisioning, concurrent schema applies, and actual deployment | Smoke tests against a disposable remote Worker and D1 instance; local success does not replace these |
| Dashboard | Browser smoke test through the same API used by other clients against a local Worker with migrated system rules, covering first-admin setup and signed-in flows |

The root check is `bun run check`: formatting/lint, strict TypeScript for the Worker and dashboard, the JavaScript client build and tests, local Worker tests including dashboard asset serving, the dashboard bundle build, and the standalone Worker dry-run build. Dashboard changes also need a browser pass through first-admin setup, sign-in, records, schema, API rules, and snapshots at `/_/` against a local Worker with migrated system rules. Add an import-boundary check when feature modules need enforcement. Before release, a clean Cloudflare account must pass the [remote gates](docs/v0.1.md#release-gates). These checks are requirements, not claims that GitHub branch protection or CI is already installed.
