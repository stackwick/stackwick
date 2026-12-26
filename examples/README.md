# Stackwick examples and hosted checks

## Disposable project tracker

From the repository root with the project's Node.js and Bun versions:

```sh
node examples/project-tracker.mjs
```

The example starts a local Worker with its own temporary D1 database, runs the
committed bootstrap migrations, and sets up a project tracker through the SDK.
It creates projects, accounts, memberships, tasks, and task updates; tests
viewer and editor permissions; and reports task counts, effort, and completion
across paginated results. It also checks `SET NULL` and `CASCADE` behavior. The
example stops the Worker and deletes its temporary database, including fixture
collections, accounts, and migrations, on success or failure. Running it again
starts fresh. It never uses a hosted or existing local database.

## Hosted Worker smoke test

Set `STACKWICK_URL` to the deployed Worker origin. The public checks do not need
credentials:

```sh
bun run test.ts
```

Set `STACKWICK_ADMIN_EMAIL` and `STACKWICK_ADMIN_PASSWORD` in the environment
for authenticated checks. On a **disposable deployment with its own D1 database**,
enable the write suite:

```sh
bun run test.ts --fixtures --rows=80
```

The fixture suite checks schema races and rollback, CRUD and API rules,
session management, filtering, paginated CSV, and snapshot import. It also
builds a support desk by creating account, ticket, and reply collections.
Customers open tickets and see only their own conversations. An agent replies
and resolves a ticket after a schema update, then the runner verifies open and
resolved totals across multiple pages. The suite reports aggregate fixture
values and per-route/status HTTP latency
(min, mean, p50, p95, and max in milliseconds). The HTTP measurements include
network time through response headers; they do not measure Worker CPU time.
Use `--rows` to choose between 30 and 500 matching fixture records.

The test removes fixture accounts, records, and sessions, and revokes the
operator session used by the runner. Empty fixture collections and their schema
revisions remain because there is no drop API. To get a clean slate on
Cloudflare, discard the **disposable** Worker and D1 database. The smoke runner
verifies served dashboard assets and the CSV exporter, but the real Deploy to
Cloudflare button, secret prompt, and browser interactions remain manual checks.
