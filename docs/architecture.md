# Architecture

Modular monolith. One deployable Worker, feature-first TypeScript modules, thin Hono routes, direct D1 SQL. Each module owns the boundary below; schema writes and authorization decisions stay in the Worker, not the dashboard.

| Module | Owns | Does not own |
| --- | --- | --- |
| `src/worker.ts` | Wiring, bindings, route mounting | Domain logic, migration execution on startup |
| `src/collections/` | Collection catalog reads and collection HTTP routes | Admin credentials, record operations, publishing schema mutations |
| `src/records/` | Record routes, validation, projection, pagination, reads and writes, authorization handoff | Admin credentials, schema publishing |
| `src/auth/` | Auth identities, password verification and upgrades, session issuance and revocation | Collection record permissions |
| `src/authorization/` | Operation policy and compiled SQL rule predicates | HTTP details, record payload parsing |
| `src/schema/` | JSON schema snapshots, validation, SQL compilation, revision checks and atomic apply | Dashboard state or cloud credentials |
| `src/platform/d1/` | D1-specific query/transaction mechanics | Product policy |
| `dashboard/` | Same-origin operator UI | Direct D1 access, second validation/authorization implementation |
| `packages/client/` | JavaScript and TypeScript wrapper for the HTTP API | Worker internals, validation and authorization policy |

## Collection API

Every collection, whether base, auth, or system, uses one collection API and the same authorization model. Collection kind and access rules apply invariants and permissions through the target collection; they do not add separate routes or operations. Authorization evaluates the resolved session context, the requested operation, and the collection's policy. System collection rules and schema invariants apply to every caller.

The [HTTP contracts](contracts.md) are the shared interface for client libraries in any language. The JavaScript client depends only on that interface and standard Fetch APIs.

Request middleware resolves the bearer token into a session context containing the auth collection and account record. The HTTP boundary extracts parameters, query values, and JSON, then maps typed record API results to responses. The record API resolves the session, operation, collection, and stored rule. Application rules compile to parameterized SQL predicates when saved; the record query carries that predicate alongside live-session and schema-revision checks so D1 evaluates the policy in the same statement as pagination or writes. Unset rules and system collections require a live superuser session, except that the stored `__admins.create` rule is evaluated for anonymous callers so its `empty(__admins)` guard can create the first admin atomically. Live superusers bypass application rules, and the last admin cannot be deleted.

The shared collection record API dispatches auth account handling to the auth module, which owns email normalization, password verification, and private credential storage. Every collection, including `__admins`, uses the same record read and write path and response projection. Changing an auth record's email or password requires a live superuser; its application fields still follow collection rules.

Record listing and lookup use one read path for all collection kinds. The catalog supplies the table, projection, and generated timestamp fields. The rule predicate applies before pagination. The Worker injects initial field definitions at creation, and the initial migration stores them in the bootstrap catalog. Generated timestamps can be removed. The records module always returns the protected `id`; the auth module owns protected credential fields.

A single-record relation stores a target record ID. The source collection's write rule controls who can set the relation, and the Worker checks target existence in the write transaction. The target collection's read rules apply when reading the target record. D1 foreign keys prevent dangling links and apply `RESTRICT`, `SET NULL`, or `CASCADE` on deletion. The Worker authorizes the requested delete; D1 applies any resulting changes to referencing records within the same statement. The schema compiler creates those constraints through the normal revision-checked schema apply.

Password login (`auth-with-password`), `me`, and logout use the same auth collection lookup for every account. The catalog identifies the auth table and its visible fields. Password verification accepts current peppered PBKDF2 verifiers, unpeppered or weaker PBKDF2 verifiers, and legacy `scrypt-v1` verifiers; a successful sign-in with an outdated verifier upgrades it atomically with session issuance, while stronger unpeppered work factors are not downgraded. The Worker passes the non-empty `PASSWORD_PEPPER` binding into auth operations, which mix it into new verifiers without persisting it. The session stays scoped to that table and account. Operator authorization checks for a live session in the reserved system collection. `__sessions` is a system collection addressed through the same record API; the auth module still issues verifier material and never exposes it through that API.

## Local and hosted boundaries

The local server runs the same Worker with simulated bindings. There is no separate dev backend. The standalone backend owns schema tooling and project scripts. The CLI repo should rely on the tagged project's documented command contract, not import Worker internals or carry a second schema compiler.

Deployment bootstraps the system schema before admin login exists. The schema API reads fields and indexes from `__collections` and accepts structured changes. Managed storage fields appear in the same catalog arrays, while application fields can be added, hidden, or removed together with dependent indexes. A schema import uses the same validation and SQL compiler to translate a JSON snapshot into supported changes against the destination catalog. The CLI delegates to the backend's schema implementation. Schema writes are explicit admin operations.

The same-origin dashboard route, `/_/`, serves the React console bundled from `dashboard/` to `dashboard/build/`, with its scripts and styles routed from the same origin under a restrictive CSP. The dashboard calls the HTTP API through `@stackwick/client` and keeps its bearer token only in the SDK instance for that sign-in. It offers first-admin creation only through the collection record API, then signs in; it does not access D1, compile rules, or duplicate server validation and authorization. See the [dashboard design direction](dashboard-design.md).

Each apply commits the D1 schema and catalog with its bookkeeping in `__migrations`. The catalog supplies schema exports. The ledger tracks applied revisions and lets the backend reject reused apply IDs.
