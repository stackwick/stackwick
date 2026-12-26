import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createStackwickClient,
  StackwickApiError,
  StackwickResponseError,
} from "@stackwick/client";

function response(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ data, error: null }),
  };
}

function errorResponse(status, error) {
  return {
    ok: false,
    status,
    json: async () => ({ data: null, error }),
  };
}

test("client sends documented requests and returns typed envelope data", async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const { pathname: path, searchParams } = new URL(url);
    if (path === "/api/health") return response({ status: "ok" });
    if (path === "/ready") return response({ ready: true });
    if (path === "/api/collections/team_notes/records") {
      if (init.method === "POST")
        return response({ id: "record-1", title: "Created" }, 201);
      return response({
        page: Number(searchParams.get("page") ?? 1),
        perPage: Number(searchParams.get("perPage") ?? 25),
        totalPages: 2,
        totalItems: 51,
        items: [{ id: "record-1", title: "Listed" }],
      });
    }
    if (path === "/api/collections/team_notes/records/id%2Fwith%20space") {
      if (init.method === "GET")
        return response({ id: "id/with space", title: "Viewed" });
      if (init.method === "PATCH")
        return response({ id: "id/with space", title: "Updated" });
      return response(null);
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  const client = createStackwickClient({
    baseUrl: "https://stackwick.test/",
    token: "initial-token",
    fetch,
  });
  const controller = new AbortController();

  assert.deepEqual(await client.health({ signal: controller.signal }), {
    status: "ok",
  });
  assert.deepEqual(await client.ready(), { ready: true });
  assert.deepEqual(
    await client.createRecord(
      "team_notes",
      { title: "Created" },
      { signal: controller.signal },
    ),
    { id: "record-1", title: "Created" },
  );
  assert.deepEqual(
    await client.listRecords("team_notes", {
      page: 2,
      perPage: 50,
      filter: { field: "title", value: 'A+B & "C"' },
      sort: { field: "created_at", direction: "desc" },
      signal: controller.signal,
    }),
    {
      page: 2,
      perPage: 50,
      totalPages: 2,
      totalItems: 51,
      items: [{ id: "record-1", title: "Listed" }],
    },
  );
  assert.deepEqual(await client.getRecord("team_notes", "id/with space"), {
    id: "id/with space",
    title: "Viewed",
  });
  assert.deepEqual(
    await client.updateRecord("team_notes", "id/with space", {
      title: "Updated",
    }),
    { id: "id/with space", title: "Updated" },
  );
  assert.equal(await client.deleteRecord("team_notes", "id/with space"), null);
  assert.deepEqual(await client.listRecords("team_notes"), {
    page: 1,
    perPage: 25,
    totalPages: 2,
    totalItems: 51,
    items: [{ id: "record-1", title: "Listed" }],
  });

  assert.deepEqual(
    calls.map(({ url, init }) => [init.method, url]),
    [
      ["GET", "https://stackwick.test/api/health"],
      ["GET", "https://stackwick.test/ready"],
      ["POST", "https://stackwick.test/api/collections/team_notes/records"],
      [
        "GET",
        "https://stackwick.test/api/collections/team_notes/records?page=2&perPage=50&filterField=title&filterValue=%22A%2BB+%26+%5C%22C%5C%22%22&sort=created_at&direction=desc",
      ],
      [
        "GET",
        "https://stackwick.test/api/collections/team_notes/records/id%2Fwith%20space",
      ],
      [
        "PATCH",
        "https://stackwick.test/api/collections/team_notes/records/id%2Fwith%20space",
      ],
      [
        "DELETE",
        "https://stackwick.test/api/collections/team_notes/records/id%2Fwith%20space",
      ],
      ["GET", "https://stackwick.test/api/collections/team_notes/records"],
    ],
  );
  for (const { init } of calls) {
    assert.equal(init.headers.Accept, "application/json");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
  }
  for (const { init } of calls.slice(2)) {
    assert.equal(init.headers.Authorization, "Bearer initial-token");
  }
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(calls[1].init.headers.Authorization, undefined);
  assert.equal(calls[0].init.signal, controller.signal);
  assert.equal(calls[1].init.signal, undefined);
  assert.equal(calls[0].init.body, undefined);
  assert.equal(calls[2].init.headers["Content-Type"], "application/json");
  assert.equal(calls[2].init.body, JSON.stringify({ title: "Created" }));
  assert.equal(calls[3].init.headers["Content-Type"], undefined);
  assert.equal(calls[5].init.headers["Content-Type"], "application/json");
  assert.equal(calls[5].init.body, JSON.stringify({ title: "Updated" }));
  assert.equal(calls[6].init.body, undefined);
  assert.equal(calls[7].init.body, undefined);
});

test("sign-in keeps the token in memory, notifies, and sign-out clears it", async () => {
  const calls = [];
  const tokenEvents = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const path = new URL(url).pathname;
    if (path === "/api/collections/members/auth-with-password") {
      return response({
        token: "session-token",
        expiresAt: "2026-12-25T11:00:00.000Z",
      });
    }
    if (path === "/api/collections/members/auth/me") {
      return response({ id: "member-1", display_name: "Member" });
    }
    if (path === "/api/collections/members/auth/logout") return response(null);
    throw new Error(`Unexpected URL: ${url}`);
  };
  const client = createStackwickClient({
    baseUrl: "https://stackwick.test",
    fetch,
    onTokenChange: (token) => tokenEvents.push(token),
  });

  assert.equal(client.getToken(), undefined);
  const session = await client.authWithPassword("members", {
    email: "member@example.test",
    password: "password",
  });
  assert.deepEqual(session, {
    token: "session-token",
    expiresAt: "2026-12-25T11:00:00.000Z",
  });
  assert.equal(client.getToken(), "session-token");
  assert.deepEqual(tokenEvents, ["session-token"]);
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(
    calls[0].init.body,
    JSON.stringify({ email: "member@example.test", password: "password" }),
  );

  assert.deepEqual(await client.me("members"), {
    id: "member-1",
    display_name: "Member",
  });
  assert.equal(calls[1].init.headers.Authorization, "Bearer session-token");

  assert.equal(await client.signOut("members"), null);
  assert.equal(calls[2].init.headers.Authorization, "Bearer session-token");
  assert.equal(client.getToken(), undefined);
  assert.deepEqual(tokenEvents, ["session-token", undefined]);

  client.setToken("replacement-token");
  assert.equal(client.getToken(), "replacement-token");
  client.setToken("replacement-token");
  client.setToken(null);
  assert.equal(client.getToken(), undefined);
  assert.deepEqual(tokenEvents, [
    "session-token",
    undefined,
    "replacement-token",
    undefined,
  ]);
});

test("sign-in omits an existing token and failed sign-out keeps the session", async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const path = new URL(url).pathname;
    if (path.endsWith("/auth-with-password")) {
      return response({
        token: "new-token",
        expiresAt: "2026-12-25T11:00:00.000Z",
      });
    }
    if (path.endsWith("/auth/logout")) {
      return errorResponse(401, {
        code: "unauthorized",
        message: [
          "A valid session with permission for this operation is required.",
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  const client = createStackwickClient({
    baseUrl: "https://stackwick.test",
    token: "existing-token",
    fetch,
  });

  await client.authWithPassword("members", {
    email: "member@example.test",
    password: "password",
  });
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(client.getToken(), "new-token");

  await assert.rejects(
    client.signOut("members"),
    (error) =>
      error instanceof StackwickApiError &&
      error.status === 401 &&
      error.code === "unauthorized",
  );
  assert.equal(calls[1].init.headers.Authorization, "Bearer new-token");
  assert.equal(client.getToken(), "new-token");
});

test("API errors include status, code, messages, and field details", async () => {
  const client = createStackwickClient({
    baseUrl: "https://stackwick.test",
    token: "secret-token",
    fetch: async () =>
      errorResponse(400, {
        code: "invalid_record",
        message: ["Title is required.", "Check the record fields."],
        details: [
          { code: "required", field: "title" },
          { code: "invalid_type", field: "rank", offset: 2 },
        ],
        offset: 4,
      }),
  });

  await assert.rejects(client.createRecord("notes", { title: "" }), (error) => {
    assert.ok(error instanceof StackwickApiError);
    assert.equal(error.name, "StackwickApiError");
    assert.equal(error.status, 400);
    assert.equal(error.code, "invalid_record");
    assert.deepEqual(error.messages, [
      "Title is required.",
      "Check the record fields.",
    ]);
    assert.equal(error.message, "Title is required. Check the record fields.");
    assert.deepEqual(error.details, [
      { code: "required", field: "title" },
      { code: "invalid_type", field: "rank", offset: 2 },
    ]);
    assert.equal(error.offset, 4);
    return true;
  });
});

test("an in-flight logout does not clear a replacement token", async () => {
  const logout = Promise.withResolvers();
  const client = createStackwickClient({
    baseUrl: "https://stackwick.test",
    token: "initial-token",
    fetch: () => logout.promise,
  });
  const pending = client.signOut("members");
  client.setToken("replacement-token");
  logout.resolve(response(null));
  await pending;
  assert.equal(client.getToken(), "replacement-token");
});

test("token storage saves sign-in, restores across clients, and clears on logout", async () => {
  const writes = [];
  let stored = null;
  const options = {
    baseUrl: "https://stackwick.test",
    tokenStorage: {
      async getToken() {
        return stored;
      },
      async setToken(token) {
        await Promise.resolve();
        stored = token;
        writes.push(token);
      },
    },
    async fetch(url, init) {
      const path = new URL(url).pathname;
      if (path.endsWith("/auth-with-password")) {
        assert.equal(init.headers.Authorization, undefined);
        return response({
          token: "stored-session",
          expiresAt: "2026-12-25T11:00:00.000Z",
        });
      }
      assert.equal(init.headers.Authorization, "Bearer stored-session");
      return response(path.endsWith("/auth/me") ? { id: "member-1" } : null);
    },
  };

  await createStackwickClient(options).authWithPassword("members", {
    email: "member@example.test",
    password: "unused",
  });
  assert.deepEqual(writes, ["stored-session"]);

  const restarted = createStackwickClient(options);
  assert.deepEqual(await restarted.me("members"), { id: "member-1" });
  assert.equal(restarted.getToken(), "stored-session");
  await restarted.signOut("members");
  assert.equal(restarted.getToken(), undefined);
  assert.equal(stored, null);
  assert.deepEqual(writes, ["stored-session", null]);
});

test("a pending restore cannot overwrite an explicit token change", async () => {
  const restore = Promise.withResolvers();
  const reading = Promise.withResolvers();
  let stored;
  const client = createStackwickClient({
    baseUrl: "https://stackwick.test",
    tokenStorage: {
      getToken() {
        reading.resolve();
        return restore.promise;
      },
      setToken(token) {
        stored = token;
      },
    },
    async fetch(_url, init) {
      assert.equal(init.headers.Authorization, "Bearer replacement-token");
      return response({ id: "member-1" });
    },
  });

  const pending = client.me("members");
  await Promise.race([reading.promise, pending]);
  await client.setToken("replacement-token");
  restore.resolve("stale-token");
  await pending;
  assert.equal(client.getToken(), "replacement-token");
  assert.equal(stored, "replacement-token");
});

test("a failed save does not block a queued clear", async () => {
  const saving = Promise.withResolvers();
  const save = Promise.withResolvers();
  const storageError = new Error("Storage unavailable");
  const writes = [];
  const client = createStackwickClient({
    baseUrl: "https://stackwick.test",
    tokenStorage: {
      getToken: () => null,
      setToken(token) {
        writes.push(token);
        if (token !== null) {
          saving.resolve();
          return save.promise;
        }
      },
    },
  });

  const pendingSave = client.setToken("replacement-token");
  const rejected = assert.rejects(
    pendingSave,
    (error) => error === storageError,
  );
  await saving.promise;
  const pendingClear = client.setToken(null);
  await Promise.resolve();
  assert.deepEqual(writes, ["replacement-token"]);
  save.reject(storageError);

  await rejected;
  await pendingClear;
  assert.deepEqual(writes, ["replacement-token", null]);
  assert.equal(client.getToken(), undefined);
});

test("a malformed sign-in response leaves the previous token intact", async () => {
  const client = createStackwickClient({
    baseUrl: "https://stackwick.test",
    token: "initial-token",
    fetch: async () => response({}),
  });
  await assert.rejects(
    client.authWithPassword("members", {
      email: "member@example.test",
      password: "unused",
    }),
    StackwickResponseError,
  );
  assert.equal(client.getToken(), "initial-token");
});

test("invalid responses fail without echoing the response body", async () => {
  const cases = [
    {
      status: 200,
      reason: "invalid_json",
      json: async () => {
        throw new SyntaxError("<body>proxy page</body>");
      },
    },
    {
      status: 200,
      reason: "invalid_envelope",
      json: async () => ({ html: "<body>proxy page</body>" }),
    },
    {
      status: 502,
      reason: "invalid_envelope",
      json: async () => ({ error: { code: 42, message: "bad" } }),
    },
    {
      status: 200,
      reason: "invalid_envelope",
      json: async () => ({
        data: null,
        error: { code: "internal_error", message: ["Hidden error."] },
      }),
    },
    {
      status: 400,
      reason: "invalid_envelope",
      json: async () => ({
        data: { leaked: true },
        error: { code: "invalid_record", message: ["Bad input."] },
      }),
    },
    {
      status: 400,
      reason: "invalid_envelope",
      json: async () => ({
        data: null,
        error: { code: "invalid_record", message: [] },
      }),
    },
    {
      status: 400,
      reason: "invalid_envelope",
      json: async () => ({
        data: null,
        error: {
          code: "invalid_record",
          message: ["Bad input."],
          details: [{ code: 42 }],
        },
      }),
    },
  ];

  for (const testCase of cases) {
    const client = createStackwickClient({
      baseUrl: "https://stackwick.test",
      fetch: async () => ({
        ok: testCase.status >= 200 && testCase.status < 300,
        status: testCase.status,
        json: testCase.json,
      }),
    });
    await assert.rejects(client.health(), (error) => {
      assert.ok(error instanceof StackwickResponseError);
      assert.equal(error.name, "StackwickResponseError");
      assert.equal(error.status, testCase.status);
      assert.equal(error.reason, testCase.reason);
      assert.doesNotMatch(error.message, /proxy page|SyntaxError/);
      return true;
    });
  }
});

test("network and abort failures propagate unchanged", async () => {
  const networkError = new TypeError("fetch failed");
  const offline = createStackwickClient({
    baseUrl: "https://stackwick.test",
    fetch: async () => {
      throw networkError;
    },
  });
  await assert.rejects(offline.health(), (error) => error === networkError);

  const controller = new AbortController();
  controller.abort();
  const abortError = new DOMException(
    "The operation was aborted.",
    "AbortError",
  );
  const aborted = createStackwickClient({
    baseUrl: "https://stackwick.test",
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw abortError;
      },
    }),
  });
  await assert.rejects(
    aborted.health({ signal: controller.signal }),
    (error) => error === abortError,
  );
});

test("client validates options, base URL, tokens, and path segments", () => {
  assert.throws(() => createStackwickClient(null), /options must be an object/);
  assert.throws(
    () => createStackwickClient({ baseUrl: "  " }),
    /baseUrl must be a non-empty string/,
  );
  assert.throws(
    () => createStackwickClient({ baseUrl: 123 }),
    /baseUrl must be a non-empty string/,
  );
  for (const baseUrl of [
    "/relative",
    "ftp://stackwick.test",
    "https://example@stackwick.test",
    "https://stackwick.test?query",
    "https://stackwick.test/#fragment",
  ]) {
    assert.throws(() => createStackwickClient({ baseUrl }), /baseUrl must be/);
  }
  assert.throws(
    () =>
      createStackwickClient({
        baseUrl: "https://stackwick.test",
        fetch: 42,
      }),
    /fetch must be a function/,
  );
  assert.throws(
    () =>
      createStackwickClient({
        baseUrl: "https://stackwick.test",
        token: "session-token",
        onTokenChange: 42,
      }),
    /onTokenChange must be a function/,
  );
  assert.throws(
    () =>
      createStackwickClient({
        baseUrl: "https://stackwick.test",
        token: 42,
      }),
    /token must be a string/,
  );
  assert.throws(
    () =>
      createStackwickClient({
        baseUrl: "https://stackwick.test",
        token: "",
      }),
    /token must be a non-empty string/,
  );

  const client = createStackwickClient({
    baseUrl: "https://stackwick.test",
    fetch: async () => response(null),
  });
  assert.throws(() => client.setToken(42), /token must be a string/);
  assert.throws(() => client.setToken(""), /token must be a non-empty string/);
  assert.throws(
    () => client.getRecord("", "record-id"),
    /collection must be a non-empty string/,
  );
  assert.throws(
    () => client.getRecord("notes", ""),
    /id must be a non-empty string/,
  );
  assert.throws(() => client.getRecord("notes", ".."), /dot segment/);
});
