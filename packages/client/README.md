# @stackwick/client

A dependency-free JavaScript and TypeScript client for the Stackwick HTTP API. Use it to check an instance, sign in, work with records, and manage collection schemas with an admin session.

## Install from this repository

The package is not yet published to npm. From the Stackwick repository root:

```sh
bun install --frozen-lockfile
cd packages/client
bun pm pack
```

From your application's directory, install the tarball:

```sh
npm install /path/to/stackwick/packages/client/stackwick-client-0.2.0.tgz
```

## Connect and list records

```ts
import { createStackwickClient } from "@stackwick/client";

const client = createStackwickClient({ baseUrl: "http://localhost:8787" });
await client.health();
await client.ready();
```

`health()` checks that the Worker can serve requests. `ready()` checks that its database is ready. To try the authenticated example, use an existing `members` account and a `notes` collection whose list rule permits that account. The example assumes `notes` exposes a required text field named `title`.

```ts
import type { Credentials, StackwickClient } from "@stackwick/client";

type Note = { id: string; title: string };

async function listNotes(client: StackwickClient, credentials: Credentials) {
  await client.authWithPassword("members", credentials);
  const account = await client.me("members");
  const page = await client.listRecords<Note>("notes", { page: 1, perPage: 25 });
  return { account, notes: page.items, totalItems: page.totalItems };
}
```

Sign-in leaves the session active for later calls. When the user chooses to log out, call `await client.signOut("members")` with the same auth collection.

## Client options

| Option | Behavior |
| --- | --- |
| `baseUrl` | Required. The absolute HTTP(S) URL of your Stackwick instance, such as `https://api.example.com`. |
| `token` | Optional initial bearer token. Use `null` to start signed out, even when storage is configured. |
| `tokenStorage` | Optional [storage hooks](#persist-a-session-with-your-platforms-storage). Without them, tokens stay in memory. |
| `fetch` | Optional Fetch-compatible function. The client uses the runtime's global `fetch` by default. |
| `onTokenChange` | Optional callback called when the in-memory token changes. It receives the new token or `undefined` when cleared. |

The package ships ESM and TypeScript declarations. In a browser, use a same-origin API URL or a deployment configured to allow your origin via CORS. When serving concurrent users, use a separate client instance per user.

## Methods

Every HTTP method accepts an optional final options object with an `AbortSignal` as `signal`. Methods return the API's `data` payload directly.

| Method | Result |
| --- | --- |
| `health(options?)` | `{ status: "ok" }` |
| `ready(options?)` | `{ ready: true }`, or an API error with code `not_ready` |
| `authWithPassword(collection, { email, password }, options?)` | `{ token, expiresAt }`; sets the current bearer token |
| `me(collection, options?)` | The signed-in account's visible fields |
| `signOut(collection, options?)` | `null`; revokes the current session and clears its token |
| `listRecords(collection, options?)` | `{ page, perPage, totalPages, totalItems, items }`; options include `page`, `perPage`, `filter`, and `sort` |
| `getRecord(collection, id, options?)` | The requested record |
| `createRecord(collection, fields, options?)` | The created record |
| `updateRecord(collection, id, fields, options?)` | The updated record; omitting a field leaves it unchanged |
| `deleteRecord(collection, id, options?)` | `null` |

Record fields are strings, numbers, booleans, or `null`. Records include an `id` and the visible fields the Worker returns. A type argument such as `listRecords<Note>("notes")` describes those fields for TypeScript. The Worker enforces field validation and collection rules. The API defaults to page `1` with `25` records per page and accepts up to `100` per page.

Use `filter: { field: "done", value: false }` for an exact field match, or set `field: "id"` to find a specific record. Use `sort: { field: "created_at", direction: "desc" }` to order matches by a visible field. Filtering happens before pagination and the total count.

Use `client.getToken()` to read the in-memory token and `await client.setToken(token)` to replace it. `await client.setToken(null)` clears it locally without revoking the server session. If the logout request fails, the token stays available for retry.

## Manage collections as an admin

Sign in to `__admins` to use these methods. The Worker checks the session and enforces schema and rule validation.

| Method | Result |
| --- | --- |
| `listCollections(options?)` | `{ revision, collections }`, including read-only system definitions |
| `getCollection(name, options?)` | `{ revision, collection }` for one collection |
| `createCollection(input, options?)` | `{ revision, collection }` with built-in fields populated |
| `updateCollection(name, input, options?)` | `{ revision, collection }` after applying the schema and any rule edits |
| `exportSchemaSnapshot(options?)` | `{ version: 1, collections }`, excluding system definitions, rules, and records |
| `importSchemaSnapshot(input, options?)` | `{ revision, applied }`; `applied` is `false` when there are no changes |

Create, update, and import all take a unique apply `id` and the destination's current `parentRevision`. For example, after signing in as an admin:

```ts
import type { StackwickClient } from "@stackwick/client";

async function createNotes(client: StackwickClient) {
  const { revision } = await client.listCollections();
  return client.createCollection({
    id: crypto.randomUUID(),
    parentRevision: revision,
    name: "notes",
    kind: "base",
    fields: [{ name: "title", type: "text", required: true }],
  });
}
```

For updates, send the complete desired `fields` and `indexes` arrays. To edit API rules, include `rules`: omit an operation to keep its rule, send `null` to clear it, or send rule source to replace it. To import, pass the exported document as `snapshot`. If an apply returns `409` (`schema_conflict`), refresh the catalog and review the change against the latest revision before retrying.

Admin accounts and session rows use the existing record methods with `__admins` and `__sessions`, respectively. See the [HTTP contracts](https://github.com/stackwick/stackwick/blob/main/docs/contracts.md) for permissions and request details.

## Persist a session with your platform's storage

Pass `tokenStorage` with synchronous or asynchronous `getToken()` and `setToken(token)` hooks. For example, in a React Native app that uses Expo SecureStore:

```ts
import { createStackwickClient } from "@stackwick/client";
import * as SecureStore from "expo-secure-store";

const key = "stackwick.members.session"; // Use a distinct key per backend and account slot.
const client = createStackwickClient({
  baseUrl: "https://api.example.com",
  tokenStorage: {
    getToken: () => SecureStore.getItemAsync(key),
    setToken: (token) =>
      token === null
        ? SecureStore.deleteItemAsync(key)
        : SecureStore.setItemAsync(key, token),
  },
});

// Restores any stored token and asks the API whether the session is still valid.
const account = await client.me("members");
```

The client reads storage before its first request that can use a bearer token. An explicit initial `token` (including `null`) bypasses that read. `client.getToken()` only returns the current in-memory token; it doesn't trigger a read. Sign-in saves the new token, successful sign-out sends `null` to clear storage, and `await client.setToken(token)` changes both memory and storage.

Storage errors reject the operation that called the hook. A failed read can be retried on the next request. A failed write leaves the in-memory change in place; retry with `await client.setToken(client.getToken() ?? null)`. This also lets you retry clearing storage after the server has already revoked the session. Restoring a token does not extend its server-side expiry.

## Handle errors

- `StackwickApiError` represents an API rejection. Use its HTTP `status` and API `code` for decisions, and `messages` or optional `details` for user feedback. Rule diagnostics may also include `offset`.
- `StackwickResponseError` represents a response the client can't interpret, such as a proxy returning HTML. It includes `status` and `reason` (`invalid_json` or `invalid_envelope`).
- Network and cancellation errors propagate from `fetch`. Token storage errors propagate from the storage hooks.

For example, to check whether a saved session is still usable when the app starts:

```ts
import { StackwickApiError, type StackwickClient } from "@stackwick/client";

async function restoreMember(client: StackwickClient) {
  try {
    return await client.me("members");
  } catch (error) {
    if (error instanceof StackwickApiError && error.status === 401) {
      await client.setToken(null);
      return null; // Show the sign-in screen.
    }
    throw error;
  }
}
```
