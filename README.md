# Stackwick

An open-source backend you deploy to your own Cloudflare account.

**Status** · Early v0.2 scaffold with a Worker, D1 bootstrap, readiness, admin accounts and sessions, base and auth collection creation, schema snapshots, collection edits, unified collection record CRUD, compiled collection API rules for all five record operations, and a same-origin operator dashboard. Ordinary accounts can sign in, read their own record, and log out. This is a proof of concept for development use.

The v0.1 design puts a collection API and a same-origin operator dashboard behind one Cloudflare Worker and one D1 database. Operators own the deployment. The standalone backend provides its own project tools, which the optional CLI uses.

## Features

- **Collections.** Base collections store application data. Auth collections store accounts and support email/password login, `me`, and server-side logout. Every collection has a typed schema and, including the system `__admins` collection, is addressed through the same collection API for list, view, create, update, and delete.
- **Administration.** Accounts in the system auth collection `__admins` have superuser access. An empty instance can create its first admin from the dashboard or through the collection API; setup closes after the first admin exists. Admins manage collection records, create accounts and other admins, and inspect and revoke sessions. Admin records use the same collection record routes as any other collection, with superuser invariants and last-admin protection applied by the Worker. The dashboard uses the same API as other clients and only keeps its session token in memory.
- **Schema changes.** Admins can create collections, add nullable fields and indexes, and remove fields except for `id` and required auth fields. Field definitions support typed defaults, checks, descriptions, and generated timestamps. Saving validates and applies changes in one request. Version 1 JSON snapshots carry application collection definitions, including field attributes and indexes, across instances. Records, accounts, and API rules stay in their original instance.
- **API rules.** Application collections have source rules for list, view, create, update, and delete. Rules compile to parameterized SQL when saved; unset rules require a live admin session, and live superusers bypass application rules. A rule-hidden mutation returns `404`. System collection definitions remain read-only.
- **Operator dashboard.** `/_/` serves a compact developer console for first-admin setup, sign-in, record management, copyable cURL examples, the system `__sessions` collection, collection creation, editing fields, indexes, and API rules, and importing and exporting schema snapshots.

## Run locally

Use Node.js `24.18.0` and Bun `1.3.14`.

```sh
bun install --frozen-lockfile
cp .dev.vars.example .dev.vars
# Strongly recommended: replace the PASSWORD_PEPPER placeholder with:
openssl rand -base64 32
bun run db:migrate:local
bun run dev
```

JSON responses use a `{ data, error }` envelope. `GET http://localhost:8787/api/health` returns `200` with `data.status: "ok"` whenever the Worker can serve requests. `GET http://localhost:8787/ready` returns `200` with `data.ready: true` after the bootstrap migrations and `503` with `error.code: "not_ready"` if the required schema is missing or D1 is unavailable. Run `bun run db:migrate:local` to apply the bootstrap migration. Local D1 state created from an earlier pre-release migration history must be recreated. See the [API response format](docs/contracts.md#response-format).

Password verifiers use peppered PBKDF2-HMAC-SHA-256 through Web Crypto with 10,000 iterations, measuring about 3 ms locally to fit below the free Workers 10 ms CPU limit. The `PASSWORD_PEPPER` Worker secret must be non-empty and stable; a random 32-byte value from `openssl rand -base64 32` is strongly recommended because short or predictable values weaken offline-attack resistance. It is mixed with `HMAC-SHA-256` before PBKDF2 and never stored in D1. Unpeppered PBKDF2, weaker peppered PBKDF2, and legacy scrypt verifiers remain accepted and outdated ones are upgraded on the next successful login; stronger unpeppered work factors are not downgraded. Missing or empty peppers fail password login and password changes closed with `503`; changing the pepper later invalidates existing peppered passwords. Verify timing on the target Workers plan and raise the work factor on deployments with larger CPU budgets. Run `bun run benchmark:password` to compare local PBKDF2 timings with legacy scrypt verification; use a host with similar CPU characteristics to the target Workers plan when tuning costs.

## Operator dashboard

`bun run dev` builds the React/Vite dashboard into `dashboard/build/` and serves it from the Worker at `/_/`. On an instance with no admin, choose **Create first admin** to name the initial account and sign in. Once an admin exists, setup closes and the form returns to sign-in. The dashboard uses [`@stackwick/client`](packages/client/README.md) for same-origin API requests. The bearer token stays in memory, so reloading requires signing in again. Browse and manage records in the right-side drawer. System collections include `__admins` and `__sessions`; use `__sessions` to inspect, revoke, or delete sessions without a separate session API. Use **New collection** to define a collection, **Collection settings** to edit fields, indexes, and API rules, or **Schema snapshots** to export definitions or preview and apply an import. See the [HTTP API](docs/contracts.md) and [dashboard design direction](docs/dashboard-design.md).

## JavaScript and TypeScript client

[`@stackwick/client`](packages/client/README.md) wraps the HTTP API for health, readiness, sign-in, record CRUD, and [admin collection management](packages/client/README.md#manage-collections-as-an-admin). It keeps sessions in memory by default and accepts [custom token storage](packages/client/README.md#persist-a-session-with-your-platforms-storage) for apps such as React Native. The package can be packed locally before its first npm release.

## Cloudflare deployment

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/stackwick/stackwick)

The button targets the backend repository and is pending a clean-account smoke test. The setup screen prompts for the `PASSWORD_PEPPER` Worker secret declared in `.dev.vars.example`; a stable random value generated with `openssl rand -base64 32` is strongly recommended. Verify the selected account and D1 database before authorizing the build. Existing deployments must set a non-empty secret with `wrangler secret put PASSWORD_PEPPER` before deploying this version; otherwise password-backed operations return `503` until a secret is configured. For manual deployment, see [Contributing](/CONTRIBUTING.md#manual-cloudflare-target).

## Admin accounts

Admin records use the same `/api/collections/__admins/records` routes as every other collection. Migrations do not create an admin account. New admin passwords and passwords in newly created auth collections must be at least 8 characters by default; existing accounts still sign in after policy changes.

While `__admins` is empty, the create rule installed by the initial bootstrap migration permits `POST /api/collections/__admins/records` without a session and a body containing `name`, `email`, and `password`. The insert checks emptiness atomically, so only one first admin can be created. After that, admin creation requires a live admin session, and deleting the last admin returns `409` with `last_admin`. The dashboard exposes the same first-admin flow under **Create first admin**.

Sign in at `POST /api/collections/__admins/auth-with-password` with an admin email and password. Use the returned `data.token` as the bearer token to create another admin at `POST /api/collections/__admins/records` with `name`, `email`, and `password` in the body. Admin records are listed, viewed, updated, and deleted through the same `/api/collections/__admins/records` routes as any other collection.

To read the signed-in admin's record, including their name, send `GET /api/collections/__admins/auth/me` with the current bearer token.

To sign out, send `POST /api/collections/__admins/auth/logout` with the current bearer token. A `200` response with `{ "data": null, "error": null }` confirms the Worker has revoked that session.

## Project docs

- [JavaScript and TypeScript client guide](packages/client/README.md)
- [v0.1 product scope and release gates](docs/v0.1.md)
- [Architecture and dependency boundaries](docs/architecture.md)
- [Collection, auth, and migration contracts](docs/contracts.md)
- [API rules compiler specification](docs/api-rules.md)
- [Dashboard design direction](docs/dashboard-design.md)
- [v0.3.0 release candidate notes](docs/v0.3.md)
- [v0.2 release notes](docs/v0.2.md)
- [Contributing and verification](CONTRIBUTING.md)
- [Instructions for coding agents](AGENTS.md)
