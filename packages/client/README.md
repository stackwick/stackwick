# @stackwick/client

A dependency-free JavaScript and TypeScript client for the Stackwick HTTP API. This package is not yet published. From the Stackwick repository, build and pack it locally:

```sh
bun install --frozen-lockfile
cd packages/client
bun pm pack
```

Install the resulting tarball in your application with `npm install /path/to/stackwick-client-0.2.0.tgz`.

```ts
import { createStackwickClient } from "@stackwick/client";

const client = createStackwickClient({ baseUrl: "http://localhost:8787" });
await client.ready();

// Supply credentials from your application.
await client.signIn("members", { email, password });
const account = await client.me("members");
const page = await client.listRecords<{ id: string; title: string }>(
  "notes",
  { page: 1, perPage: 25 },
);
await client.signOut("members");
```

The ESM package uses standard `fetch` and ships TypeScript declarations. Pass `fetch` to use your own implementation. Every HTTP method accepts an optional `signal`. In a browser, use a same-origin API URL or an origin that permits your requests via CORS.

- **Status:** `health()` checks the Worker; `ready()` checks database readiness.
- **Records:** `listRecords(collection, opts?)`, `getRecord(collection, id)`, `createRecord(collection, fields)`, `updateRecord(collection, id, fields)`, and `deleteRecord(collection, id)`. List returns pagination metadata and `items`; delete returns `null`. Record fields are scalars or `null`. Use a TypeScript type argument for the fields your collection exposes.
- **Auth:** `signIn(collection, credentials)` returns `{ token, expiresAt }` and keeps the bearer token in memory by default. `me(collection)` returns the current account and `signOut(collection)` revokes the current session and returns `null`. If the logout request fails, the token stays available for retry. Use `getToken()` and `setToken(token)` to manage an existing token; `setToken(null)` clears it locally. An optional `onTokenChange` callback receives token changes. Use a separate client instance per user when handling concurrent users on a server.
- **Errors:** `StackwickApiError` exposes HTTP `status`, API `code`, `messages`, and optional `details` and `offset`. `StackwickResponseError` identifies responses outside the expected API format. Network and cancellation errors propagate from `fetch`.

Collection rules and field validation are enforced by the Worker. See the [HTTP contracts](https://github.com/stackwick/stackwick/blob/main/docs/contracts.md) for the payloads and permissions.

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
