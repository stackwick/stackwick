import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  createHash,
  createHmac,
  pbkdf2Sync,
  randomBytes,
  randomUUID,
  scryptSync,
} from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { unstable_startWorker } from "wrangler";
import {
  createPasswordVerifier,
  verifyPassword,
} from "../src/auth/password.ts";

const run = promisify(execFile);
const testPasswordPepper = randomBytes(32).toString("base64");

function pepperedKey(value, secret) {
  return createHmac("sha256", secret).update(value).digest();
}

async function seedAdmin(persist, { email, password, name, verifier }) {
  const id = randomUUID();
  const now = new Date().toISOString();
  const storedVerifier =
    verifier ?? (await createPasswordVerifier(password, testPasswordPepper));
  const sqlString = (value) => `'${value.replaceAll("'", "''")}'`;
  await run("wrangler", [
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    persist,
    "--json",
    "--command",
    `INSERT INTO __admins
      (id, created_at, updated_at, email, password_verifier, name)
     VALUES (${sqlString(id)}, ${sqlString(now)}, ${sqlString(now)},
       ${sqlString(email)}, ${sqlString(storedVerifier)}, ${sqlString(name)})`,
  ]);
  return { id, created_at: now, updated_at: now, email, name };
}

function legacyScryptVerifier(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, {
    N: 32768,
    r: 8,
    p: 3,
    maxmem: 64 * 1024 * 1024,
  });
  return `scrypt-v1$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

function unpepperedPbkdf2Verifier(password) {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(password, salt, 10000, 32, "sha256");
  return `pbkdf2-sha256-v1$10000$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

async function startLocalWorker(persist = false, bindings = {}) {
  const worker = await unstable_startWorker({
    config: "wrangler.jsonc",
    bindings: {
      PASSWORD_PEPPER: { type: "secret_text", value: testPasswordPepper },
      ...bindings,
    },
    dev: { persist, server: { port: 0 }, inspector: { port: 0 } },
  });
  return {
    url: worker.url,
    dispose: () => worker.dispose(),
    async fetch(...args) {
      const response = await worker.fetch(...args);
      return {
        status: response.status,
        headers: response.headers,
        text: () => response.text(),
        envelope: () => response.json(),
        async json() {
          const envelope = await response.json();
          assert.deepEqual(Object.keys(envelope).sort(), ["data", "error"]);
          assert.equal(envelope.error, null);
          return envelope.data;
        },
      };
    },
  };
}

async function assertError(response, code) {
  const envelope = await response.envelope();
  assert.deepEqual(Object.keys(envelope).sort(), ["data", "error"]);
  assert.equal(envelope.data, null);
  assert.equal(envelope.error.code, code);
  assert.ok(Array.isArray(envelope.error.message));
  assert.ok(envelope.error.message.length > 0);
  assert.ok(
    envelope.error.message.every((message) => typeof message === "string"),
  );
  return envelope.error;
}

function applyLocalMigrations(persist) {
  return run("wrangler", [
    "d1",
    "migrations",
    "apply",
    "DB",
    "--local",
    "--persist-to",
    persist,
  ]);
}

test("npm client signs in and operates on records through the local Worker", async (t) => {
  const { createStackwickClient, StackwickApiError } = await import(
    "../packages/client/dist/index.js"
  );
  const persist = await mkdtemp(join(tmpdir(), "stackwick-client-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);
  const worker = await startLocalWorker(persist);
  t.after(() => worker.dispose());
  let storedToken = null;
  const options = {
    baseUrl: (await worker.url).origin,
    tokenStorage: {
      getToken: async () => storedToken,
      async setToken(token) {
        storedToken = token;
      },
    },
  };
  const client = createStackwickClient(options);
  const credentials = {
    email: "client@example.test",
    password: randomBytes(24).toString("base64url"),
  };

  assert.deepEqual(await client.health(), { status: "ok" });
  assert.deepEqual(await client.ready(), { ready: true });
  const admin = await client.createRecord("__admins", {
    ...credentials,
    name: "Client test",
  });
  await client.authWithPassword("__admins", credentials);
  const restarted = createStackwickClient(options);
  assert.deepEqual(await restarted.me("__admins"), admin);
  assert.deepEqual((await restarted.listRecords("__admins")).items, [admin]);
  await restarted.signOut("__admins");
  assert.equal(storedToken, null);
  await assert.rejects(
    client.me("__admins"),
    (error) =>
      error instanceof StackwickApiError &&
      error.status === 401 &&
      error.code === "unauthorized",
  );
});

test("npm client manages the collection catalog and snapshots as an admin", async (t) => {
  const { createStackwickClient, StackwickApiError } = await import(
    "../packages/client/dist/index.js"
  );
  const persist = await mkdtemp(join(tmpdir(), "stackwick-client-schema-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);
  const worker = await startLocalWorker(persist);
  t.after(() => worker.dispose());
  const client = createStackwickClient({ baseUrl: (await worker.url).origin });
  const credentials = {
    email: "schema-client@example.test",
    password: randomBytes(24).toString("base64url"),
  };
  const apiError = (status, code) => (error) =>
    error instanceof StackwickApiError &&
    error.status === status &&
    error.code === code;

  await assert.rejects(client.listCollections(), apiError(401, "unauthorized"));
  await client.createRecord("__admins", {
    ...credentials,
    name: "Client test",
  });
  await client.authWithPassword("__admins", credentials);
  const initial = await client.listCollections();
  assert.ok(
    initial.collections.some(
      ({ name, isSystem }) => name === "__admins" && isSystem,
    ),
  );

  const created = await client.createCollection({
    id: "create-client-notes",
    parentRevision: initial.revision,
    name: "client_notes",
    kind: "base",
    fields: [{ name: "title", type: "text", required: true }],
  });
  assert.equal(created.revision, "create-client-notes");
  const definition = await client.getCollection("client_notes");
  assert.deepEqual(definition, {
    revision: created.revision,
    collection: { ...created.collection, isSystem: false },
  });

  const update = {
    id: "update-client-notes",
    parentRevision: created.revision,
    fields: [...created.collection.fields, { name: "body", type: "text" }],
    indexes: created.collection.indexes,
    rules: { list: "true" },
  };
  const updated = await client.updateCollection("client_notes", update);
  assert.equal(updated.revision, update.id);
  assert.deepEqual(updated.collection.rules, update.rules);
  await assert.rejects(
    client.updateCollection("client_notes", {
      ...update,
      id: "stale-client-update",
    }),
    apiError(409, "schema_conflict"),
  );

  const snapshot = await client.exportSchemaSnapshot();
  const { rules: _rules, ...schema } = updated.collection;
  assert.deepEqual(snapshot, { version: 1, collections: [schema] });
  const imported = await client.importSchemaSnapshot({
    id: "import-client-notes",
    parentRevision: updated.revision,
    snapshot: {
      version: 1,
      collections: [{ ...schema, name: "imported_notes" }],
    },
  });
  assert.deepEqual(imported, {
    revision: "import-client-notes",
    applied: true,
  });
  assert.deepEqual(
    await client.importSchemaSnapshot({
      id: "compare-client-notes",
      parentRevision: imported.revision,
      snapshot,
    }),
    { revision: imported.revision, applied: false },
  );
});

function isCanonicalTimestamp(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  )
    return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

const builtInCatalogFields = [
  { name: "id", type: "text", required: true, hidden: false },
  {
    name: "created_at",
    type: "timestamp",
    required: true,
    hidden: false,
    generated: "onCreate",
  },
  {
    name: "updated_at",
    type: "timestamp",
    required: true,
    hidden: false,
    generated: "onCreateAndUpdate",
  },
];
const passwordField = {
  name: "password",
  type: "text",
  required: true,
  hidden: true,
  checks: { minLength: 8, maxLength: 256 },
};
const authStorageFields = [
  ...builtInCatalogFields,
  { name: "email", type: "text", required: true, hidden: true },
  { name: "password_verifier", type: "text", required: true, hidden: true },
];
const authCatalogFields = [...authStorageFields, passwordField];
const adminCatalogFields = [
  ...authStorageFields.map((field) =>
    field.name === "email" ? { ...field, checks: { maxLength: 254 } } : field,
  ),
  {
    name: "name",
    type: "text",
    required: true,
    hidden: false,
    checks: { maxLength: 120 },
  },
  passwordField,
];

test("liveness succeeds before D1 bootstrap", async (t) => {
  const worker = await startLocalWorker();
  t.after(() => worker.dispose());

  const origin = await worker.url;
  const health = await worker.fetch(new URL("/api/health", origin));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });

  const readiness = await worker.fetch(new URL("/ready", origin));
  assert.equal(readiness.status, 503);
});

test("transport, authorization, and service failures share the API envelope", async (t) => {
  const worker = await startLocalWorker();
  t.after(() => worker.dispose());
  const origin = await worker.url;
  const login = "/api/collections/__admins/auth-with-password";
  for (const [path, body, status, code] of [
    [login, "{", 400, "invalid_json"],
    [login, "x".repeat(8193), 413, "payload_too_large"],
    [
      "/api/collections/notes/records?perPage=101",
      undefined,
      400,
      "invalid_pagination",
    ],
    ["/api/collections", undefined, 401, "unauthorized"],
    ["/api/unknown", undefined, 404, "not_found"],
    ["/api/collections/notes/records", undefined, 503, "list_unavailable"],
  ]) {
    const response = await worker.fetch(
      new URL(path, origin),
      body === undefined
        ? undefined
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          },
    );
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    await assertError(response, code);
  }
  const pagination = await worker.fetch(
    new URL("/api/collections/notes/records?page=0&perPage=101", origin),
  );
  assert.equal(pagination.status, 400);
  assert.deepEqual(
    (await assertError(pagination, "invalid_pagination")).details,
    [
      { field: "page", code: "invalid_page" },
      { field: "perPage", code: "invalid_page_size" },
    ],
  );
});

test("the Worker serves the dashboard and its same-origin assets", async (t) => {
  const worker = await startLocalWorker();
  t.after(() => worker.dispose());
  const origin = await worker.url;
  const redirect = await worker.fetch(new URL("/_", origin), {
    redirect: "manual",
  });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("Location"), "/_/");

  const dashboard = await worker.fetch(new URL("/_/", origin));
  assert.equal(dashboard.status, 200);
  assert.match(dashboard.headers.get("Content-Type"), /^text\/html/);
  assert.match(
    dashboard.headers.get("Content-Security-Policy"),
    /connect-src 'self'/,
  );
  const html = await dashboard.text();
  assert.match(html, /<title>Stackwick Dashboard<\/title>/);
  assert.match(html, /<div id="dashboard-root"><\/div>/);
  for (const [asset, mime] of [
    ["dashboard.js", "text/javascript"],
    ["dashboard.css", "text/css"],
  ]) {
    assert.ok(html.includes(`"/_/${asset}"`));
    const response = await worker.fetch(new URL(`/_/${asset}`, origin));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type")?.split(";")[0], mime);
    assert.ok((await response.text()).length > 0);
  }
});

test("saved rules scope record operations and pagination totals to the owner", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-read-rules-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);
  const admin = {
    email: "admin@example.test",
    password: "test admin password",
  };
  await seedAdmin(persist, { ...admin, name: "Operator" });
  const worker = await startLocalWorker(persist);
  t.after(() => worker.dispose());
  const origin = await worker.url;
  const request = (method, path, token, body) =>
    worker.fetch(new URL(`/api/collections${path}`, origin), {
      method,
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
    });
  const login = async (collection, credentials) => {
    const response = await request(
      "POST",
      `/${collection}/auth-with-password`,
      null,
      credentials,
    );
    assert.equal(response.status, 200);
    return (await response.json()).token;
  };
  const token = await login("__admins", admin);
  const fields = [
    { name: "owner_id", type: "text", required: true },
    { name: "title", type: "text" },
    { name: "status", type: "text", default: "published" },
    { name: "published_at", type: "timestamp" },
  ];
  const notesFields = [
    ...builtInCatalogFields,
    ...fields.map((field) => ({ required: false, hidden: false, ...field })),
  ];
  const usersFields = [
    ...authCatalogFields,
    { name: "display_name", type: "text", required: false, hidden: false },
  ];
  assert.equal(
    (
      await request("POST", "", token, {
        id: "users",
        parentRevision: "root",
        name: "users",
        kind: "auth",
        fields: [{ name: "display_name", type: "text" }],
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request("POST", "", token, {
        id: "notes",
        parentRevision: "users",
        name: "notes",
        kind: "base",
        fields,
      })
    ).status,
    201,
  );
  const setupUser = async (name) => {
    const credentials = {
      email: `${name}@example.test`,
      password: "test account password",
    };
    const account = await request("POST", "/users/records", token, credentials);
    assert.equal(account.status, 201);
    const id = (await account.json()).id;
    const note = await request("POST", "/notes/records", token, {
      owner_id: id,
      published_at: "2000-01-01T00:00:00.000Z",
    });
    assert.equal(note.status, 201);
    return {
      id,
      token: await login("users", credentials),
      note: (await note.json()).id,
    };
  };
  const alice = await setupUser("alice");
  const bob = await setupUser("bob");
  const rule = '@auth.collection = "users" && @record.owner_id = @auth.id';
  const listRule = `${rule} && @request.method = "GET" && @request.params.collection = "notes"
    && (@request.query["note"] is null || @request.query["note"] = @record.id)
    && @record.status in ["published", "archived"]
    && @record.published_at <= @now && @now = @now`;
  const save = (id, parentRevision, rules) =>
    request("PATCH", "/notes", token, {
      id,
      parentRevision,
      fields: notesFields,
      indexes: [],
      rules,
    });
  assert.equal(
    (await request("GET", "/notes/records", alice.token)).status,
    401,
  );
  const invalidRules = await save("invalid-rules", "notes", {
    list: "@record.nonexistent = true",
    view: "@record.also_missing = true",
  });
  assert.equal(invalidRules.status, 400);
  assert.deepEqual(
    (await assertError(invalidRules, "invalid_rule")).details.map(
      ({ field }) => field,
    ),
    ["rules.list", "rules.view"],
  );
  assert.equal(
    (await save("owner-rules", "notes", { list: listRule, view: rule })).status,
    200,
  );
  const catalog = await request("GET", "/notes", token);
  assert.deepEqual((await catalog.json()).collection.rules, {
    list: listRule,
    view: rule,
  });
  for (const [owner, other] of [
    [alice, bob],
    [bob, alice],
  ]) {
    const page = await request("GET", "/notes/records?perPage=1", owner.token);
    assert.equal(page.status, 200);
    const { totalItems, totalPages, items } = await page.json();
    assert.deepEqual(
      [totalItems, totalPages, items.map(({ id }) => id)],
      [1, 1, [owner.note]],
    );
    assert.equal(
      (await request("GET", `/notes/records/${owner.note}`, owner.token))
        .status,
      200,
    );
    assert.equal(
      (await request("GET", `/notes/records/${other.note}`, owner.token))
        .status,
      404,
    );
  }
  assert.equal(
    (await (await request("GET", "/notes/records", token)).json()).totalItems,
    2,
  );
  const hidden = [];
  for (const changes of [
    { status: "draft", published_at: "2000-01-01T00:00:00.000Z" },
    { published_at: "2999-01-01T00:00:00.000Z" },
    { published_at: null },
  ]) {
    const inserted = await request("POST", "/notes/records", token, {
      owner_id: alice.id,
      ...changes,
    });
    assert.equal(inserted.status, 201);
    hidden.push((await inserted.json()).id);
  }
  const visible = await request("GET", "/notes/records?perPage=1", alice.token);
  assert.equal(visible.status, 200);
  const { totalItems, totalPages, items } = await visible.json();
  assert.deepEqual(
    [totalItems, totalPages, items.map(({ id }) => id)],
    [1, 1, [alice.note]],
  );
  for (const id of hidden)
    assert.equal(
      (await request("DELETE", `/notes/records/${id}`, token)).status,
      200,
    );
  const filtered = await request(
    "GET",
    `/notes/records?note=${bob.note}`,
    alice.token,
  );
  assert.equal(filtered.status, 200);
  assert.equal((await filtered.json()).totalItems, 0);
  const filterQuery = new URLSearchParams({
    filterField: "id",
    filterValue: JSON.stringify(bob.note),
  });
  const ruleAndFilter = await request(
    "GET",
    `/notes/records?${filterQuery}`,
    alice.token,
  );
  assert.equal(ruleAndFilter.status, 200);
  assert.deepEqual((await ruleAndFilter.json()).items, []);
  const duplicate = await request(
    "GET",
    "/notes/records?note=a&note=b",
    alice.token,
  );
  assert.equal(duplicate.status, 400);
  await assertError(duplicate, "invalid_rule_query");
  assert.equal(
    (
      await save("invalid-rule", "owner-rules", {
        list: "@record.unknown = true",
      })
    ).status,
    400,
  );
  assert.equal(
    (await save("clear-list", "owner-rules", { list: null })).status,
    200,
  );
  assert.equal(
    (await request("GET", "/notes/records", alice.token)).status,
    401,
  );
  assert.equal(
    (await request("GET", `/notes/records/${alice.note}`, alice.token)).status,
    200,
  );
  const create = (caller, owner_id) =>
    request("POST", "/notes/records", caller, { owner_id });
  assert.equal((await create(alice.token, alice.id)).status, 401);
  assert.equal(
    (
      await save("allow-owner-create", "clear-list", {
        create:
          '@auth.collection = "users" && @new.owner_id = @auth.id && !@request.body.title:isset',
      })
    ).status,
    200,
  );
  assert.equal((await create(alice.token, bob.id)).status, 401);
  assert.equal((await create(null, alice.id)).status, 401);
  assert.equal((await create(alice.token, alice.id)).status, 201);
  assert.equal(
    (
      await request("POST", "/notes/records", alice.token, {
        owner_id: alice.id,
        title: null,
      })
    ).status,
    401,
  );
  assert.equal((await create(token, bob.id)).status, 201);
  assert.equal(
    (await (await request("GET", "/notes/records", token)).json()).totalItems,
    4,
  );
  assert.equal(
    (await save("clear-create", "allow-owner-create", { create: null })).status,
    200,
  );
  assert.equal((await create(alice.token, alice.id)).status, 401);
  const update = (id, body, caller = alice.token) =>
    request("PATCH", `/notes/records/${id}`, caller, body);
  const remove = (id, caller = alice.token) =>
    request("DELETE", `/notes/records/${id}`, caller);
  assert.equal(
    (
      await save("allow-owner-writes", "clear-create", {
        update: `${rule} && @request.params.id = @record.id && !@request.body.owner_id:isset && !@new.published_at:changed && @request.body.title != "blocked"`,
        delete: rule,
      })
    ).status,
    200,
  );
  const edited = await update(alice.note, { title: "edited" });
  assert.equal(edited.status, 200);
  assert.equal((await edited.json()).title, "edited");
  assert.equal(
    (
      await update(alice.note, {
        title: "edited",
        published_at: "2000-01-01T00:00:00.000Z",
      })
    ).status,
    200,
  );
  for (const changes of [
    { owner_id: bob.id },
    { owner_id: alice.id, title: "same owner explicitly submitted" },
    { title: null },
    { title: "blocked" },
    { title: "edited", published_at: null },
    { title: "edited", published_at: "2000-01-01T00:00:00.001Z" },
  ]) {
    assert.equal((await update(alice.note, changes)).status, 404);
  }
  const unchanged = await request(
    "GET",
    `/notes/records/${alice.note}`,
    alice.token,
  );
  const saved = await unchanged.json();
  assert.equal(saved.title, "edited");
  assert.equal(saved.published_at, "2000-01-01T00:00:00.000Z");
  assert.equal((await update(bob.note, { title: "intruder" })).status, 404);
  assert.equal((await remove(bob.note)).status, 404);
  assert.equal((await remove(alice.note)).status, 200);
  assert.equal((await remove(alice.note)).status, 404);
  assert.equal(
    (await update(bob.note, { title: "blocked" }, token)).status,
    200,
  );
  assert.equal((await remove(bob.note, token)).status, 200);
  const accountPath = `/users/records/${alice.id}`;
  assert.equal(
    (
      await request("PATCH", "/users", token, {
        id: "allow-profile-edits",
        parentRevision: "allow-owner-writes",
        fields: usersFields,
        indexes: [],
        rules: {
          update: '@auth.collection = "users" && @record.id = @auth.id',
        },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request("PATCH", accountPath, alice.token, {
        display_name: "Alice",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request("PATCH", accountPath, alice.token, {
        email: "other@example.test",
      })
    ).status,
    401,
  );
});

test("the first admin can be created while __admins is empty and the last admin cannot be deleted", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-first-admin-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);
  const worker = await startLocalWorker(persist);
  t.after(() => worker.dispose());
  const origin = await worker.url;
  const firstPassword = `${"🙂".repeat(224)}${randomBytes(24).toString("base64url")}`;
  const secondPassword = randomBytes(24).toString("base64url");
  const post = (path, body, token, method = "POST") =>
    worker.fetch(new URL(path, origin), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const createAdmin = (body, token) =>
    post("/api/collections/__admins/records", body, token);

  assert.equal((await createAdmin({ name: "First Admin" })).status, 400);
  const shortPassword = await createAdmin({
    name: "First Admin",
    email: "first@example.test",
    password: "1234567",
  });
  assert.equal(shortPassword.status, 400);
  assert.deepEqual(await shortPassword.envelope(), {
    data: null,
    error: {
      code: "invalid_credentials",
      message: ["Password must be at least 8 characters."],
      details: [{ field: "password", code: "min_length" }],
    },
  });
  const invalidAdmin = await createAdmin({
    email: "not-an-email",
    password: "1234567",
  });
  assert.equal(invalidAdmin.status, 400);
  assert.deepEqual(await invalidAdmin.envelope(), {
    data: null,
    error: {
      code: "invalid_credentials",
      message: [
        "Enter a valid email address, such as name@example.com.",
        "Password must be at least 8 characters.",
        "Name is required.",
      ],
      details: [
        { field: "email", code: "invalid_email" },
        { field: "password", code: "min_length" },
        { field: "name", code: "required" },
      ],
    },
  });
  const valid = {
    name: "First Admin",
    email: "first@example.test",
    password: firstPassword,
  };
  for (const [body, error] of [
    [{ ...valid, name: "界".repeat(121) }, "invalid_record"],
    [
      { ...valid, email: `${"a".repeat(243)}@example.test` },
      "invalid_credentials",
    ],
    [{ ...valid, password: "🙂".repeat(257) }, "invalid_credentials"],
  ]) {
    const response = await createAdmin(body);
    assert.equal(response.status, 400);
    await assertError(response, error);
  }

  const contenders = [
    {
      name: "First Admin",
      email: "first@example.test",
      password: firstPassword,
    },
    {
      name: "Other Admin",
      email: "other@example.test",
      password: firstPassword,
    },
  ];
  const created = await Promise.all(
    contenders.map((body) => createAdmin(body)),
  );
  assert.deepEqual(
    created.map((response) => response.status).sort(),
    [201, 401],
  );
  const winner = created.find((response) => response.status === 201);
  const winnerRecord = await winner.json();
  assert.deepEqual(Object.keys(winnerRecord).sort(), [
    "created_at",
    "id",
    "name",
    "updated_at",
  ]);
  assert.match(winnerRecord.id, /^[a-f0-9-]{36}$/);
  const first = contenders[created.indexOf(winner)] ?? contenders[0];
  const loser = created.find((response) => response.status === 401);
  assert.equal(loser.headers.get("WWW-Authenticate"), "Bearer");
  await assertError(loser, "unauthorized");

  const closed = await createAdmin({
    name: "Late Admin",
    email: "late@example.test",
    password: secondPassword,
  });
  assert.equal(closed.status, 401);
  await assertError(closed, "unauthorized");

  const login = await post("/api/collections/__admins/auth-with-password", {
    email: first.email,
    password: first.password,
  });
  assert.equal(login.status, 200);
  const { token } = await login.json();
  const second = await createAdmin(
    {
      name: "界".repeat(120),
      email: "second@example.test",
      password: secondPassword.slice(0, 8),
    },
    token,
  );
  assert.equal(second.status, 201);
  const secondRecord = await second.json();
  assert.equal(secondRecord.name, "界".repeat(120));
  assert.equal(
    (
      await post("/api/collections/__admins/auth-with-password", {
        email: "second@example.test",
        password: secondPassword.slice(0, 8),
      })
    ).status,
    200,
  );
  const invalidRename = await post(
    `/api/collections/__admins/records/${secondRecord.id}`,
    { name: "界".repeat(121) },
    token,
    "PATCH",
  );
  assert.equal(invalidRename.status, 400);
  assert.deepEqual(
    (await assertError(invalidRename, "invalid_record")).details,
    [{ field: "name", code: "max_length" }],
  );

  const deletedSecond = await post(
    `/api/collections/__admins/records/${secondRecord.id}`,
    undefined,
    token,
    "DELETE",
  );
  assert.equal(deletedSecond.status, 200);

  const deletedLast = await post(
    `/api/collections/__admins/records/${winnerRecord.id}`,
    undefined,
    token,
    "DELETE",
  );
  assert.equal(deletedLast.status, 409);
  await assertError(deletedLast, "last_admin");
  assert.equal(
    (await post("/api/collections/__admins/auth/me", undefined, token, "GET"))
      .status,
    200,
  );
});

test("collection record creation requires a live admin session for every collection", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-create-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);

  const seededPassword = randomBytes(24).toString("base64url");
  const addedPassword = randomBytes(24).toString("base64url");
  const seeded = {
    email: "seeded@example.test",
    password: seededPassword,
    name: "Seeded Admin",
  };
  await seedAdmin(persist, seeded);
  const worker = await startLocalWorker(persist);
  try {
    const origin = await worker.url;
    const admins = "/api/collections/__admins";
    const post = (path, body, token) =>
      worker.fetch(new URL(path, origin), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
    const create = (body, token) => post(`${admins}/records`, body, token);
    const added = {
      email: "added@example.test",
      password: addedPassword,
      name: "Added Admin",
    };

    for (const token of [undefined, "incorrect"]) {
      const denied = await create(added, token);
      assert.equal(denied.status, 401);
      assert.equal(denied.headers.get("WWW-Authenticate"), "Bearer");
    }
    assert.equal(
      (
        await post(
          "/api/collections/notes/records",
          { title: "Denied" },
          "incorrect",
        )
      ).status,
      401,
    );

    const login = await post(`${admins}/auth-with-password`, {
      email: seeded.email,
      password: seeded.password,
    });
    assert.equal(login.status, 200);
    const { token, expiresAt } = await login.json();
    assert.equal(typeof token, "string");
    assert.equal(isCanonicalTimestamp(expiresAt), true);
    assert.ok(Date.parse(expiresAt) > Date.now());

    const created = await create(added, token);
    assert.equal(created.status, 201);
    const addedAdmin = await created.json();
    assert.deepEqual(Object.keys(addedAdmin).sort(), [
      "created_at",
      "id",
      "name",
      "updated_at",
    ]);
    assert.equal(addedAdmin.name, "Added Admin");
    assert.match(addedAdmin.id, /^[a-f0-9-]{36}$/);
    assert.equal(addedAdmin.created_at, addedAdmin.updated_at);

    const missingName = await create(
      { email: "missing@example.test", password: added.password },
      token,
    );
    assert.equal(missingName.status, 400);
    await assertError(missingName, "invalid_record");

    const invalidCredentials = await create(
      { ...added, email: "not-an-email" },
      token,
    );
    assert.equal(invalidCredentials.status, 400);
    await assertError(invalidCredentials, "invalid_credentials");

    const conflict = await create({ ...added, name: "Duplicate Admin" }, token);
    assert.equal(conflict.status, 409);
    await assertError(conflict, "create_conflict");

    const addedLogin = await post(`${admins}/auth-with-password`, {
      email: added.email,
      password: added.password,
    });
    assert.equal(addedLogin.status, 200);
  } finally {
    await worker.dispose();
  }
  const { stdout } = await run("wrangler", [
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    persist,
    "--json",
    "--command",
    "SELECT id, email, name, password_verifier FROM __admins ORDER BY email",
  ]);
  const rows = JSON.parse(stdout)[0].results;
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map(({ email, name }) => ({ email, name })),
    [
      { email: "added@example.test", name: "Added Admin" },
      { email: "seeded@example.test", name: "Seeded Admin" },
    ],
  );
  for (const [row, password] of [
    [rows[0], addedPassword],
    [rows[1], seeded.password],
  ]) {
    assert.match(row.id, /^[a-f0-9-]{36}$/);
    const [format, iterations, salt, hash] = row.password_verifier.split("$");
    assert.equal(format, "pbkdf2-sha256-pepper-v1");
    assert.equal(iterations, "10000");
    assert.equal(Buffer.from(salt, "base64url").length, 16);
    assert.equal(Buffer.from(hash, "base64url").length, 32);
    assert.ok(
      pbkdf2Sync(
        pepperedKey(password, testPasswordPepper),
        Buffer.from(salt, "base64url"),
        Number(iterations),
        32,
        "sha256",
      ).toString("base64url") === hash,
      "the stored verifier matches the submitted password",
    );
  }
});

test("admin me returns the session's public record and respects logout", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-logout-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);

  const invalidToken = randomBytes(32).toString("base64url");
  const password = randomBytes(24).toString("base64url");
  const credentials = { email: "first@example.test", password };
  await seedAdmin(persist, { ...credentials, name: "First Admin" });
  const worker = await startLocalWorker(persist);
  t.after(() => worker.dispose());
  const origin = await worker.url;
  const post = (path, token, body) =>
    worker.fetch(new URL(`/api/collections/__admins/${path}`, origin), {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

  const firstLogin = await post("auth-with-password", undefined, credentials);
  assert.equal(firstLogin.status, 200);
  const first = await firstLogin.json();
  const secondLogin = await post("auth-with-password", undefined, credentials);
  assert.equal(secondLogin.status, 200);
  const second = await secondLogin.json();

  const me = (token) =>
    worker.fetch(new URL("/api/collections/__admins/auth/me", origin), {
      headers: { Authorization: `Bearer ${token}` },
    });
  assert.equal((await me(invalidToken)).status, 401);
  const profile = await me(first.token);
  assert.equal(profile.status, 200);
  assert.equal(profile.headers.get("Cache-Control"), "no-store");
  const record = await profile.json();
  assert.deepEqual(Object.keys(record).sort(), [
    "created_at",
    "id",
    "name",
    "updated_at",
  ]);
  assert.equal(record.name, "First Admin");
  assert.match(record.id, /^[a-f0-9-]{36}$/);
  assert.ok(Number.isFinite(Date.parse(record.created_at)));
  assert.equal(record.created_at, record.updated_at);
  assert.deepEqual(await (await me(second.token)).json(), record);

  assert.equal((await post("auth/logout", invalidToken)).status, 401);
  const logout = await post("auth/logout", first.token);
  assert.equal(logout.status, 200);
  assert.deepEqual(await logout.envelope(), { data: null, error: null });
  assert.equal((await post("auth/logout", first.token)).status, 401);
  assert.equal((await me(first.token)).status, 401);
  assert.deepEqual(await (await me(second.token)).json(), record);

  const newAdmin = { email: "second@example.test", password };
  assert.equal((await post("records", first.token, newAdmin)).status, 401);
  for (const fields of [{}, { name: null }, { name: 7 }]) {
    assert.equal(
      (await post("records", second.token, { ...newAdmin, ...fields })).status,
      400,
    );
  }
  assert.equal(
    (await post("records", second.token, { ...newAdmin, name: "Second Admin" }))
      .status,
    201,
  );
  const newLogin = await post("auth-with-password", undefined, newAdmin);
  assert.equal(newLogin.status, 200);
  assert.equal(
    (await (await me((await newLogin.json()).token)).json()).name,
    "Second Admin",
  );
});

test("legacy scrypt verifiers upgrade after a successful sign-in", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-rehash-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);

  const password = randomBytes(24).toString("base64url");
  const credentials = { email: "legacy@example.test", password };
  const legacyVerifier = legacyScryptVerifier(password);
  const seeded = await seedAdmin(persist, {
    ...credentials,
    name: "Legacy Admin",
    verifier: legacyVerifier,
  });
  const worker = await startLocalWorker(persist);
  let token;
  try {
    const origin = await worker.url;
    const login = (submittedPassword) =>
      worker.fetch(
        new URL("/api/collections/__admins/auth-with-password", origin),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: credentials.email,
            password: submittedPassword,
          }),
        },
      );

    const wrong = await login("wrong password");
    assert.equal(wrong.status, 401);
    await assertError(wrong, "invalid_credentials");

    const [first, second] = await Promise.all([
      login(password),
      login(password),
    ]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    ({ token } = await first.json());

    const profile = await worker.fetch(
      new URL("/api/collections/__admins/auth/me", origin),
      { headers: { Authorization: `Bearer ${token}` } },
    );
    assert.equal(profile.status, 200);
    assert.deepEqual(await profile.json(), {
      id: seeded.id,
      created_at: seeded.created_at,
      updated_at: seeded.updated_at,
      name: "Legacy Admin",
    });

    const third = await login(password);
    assert.equal(third.status, 200);
  } finally {
    await worker.dispose();
  }

  const { stdout } = await run("wrangler", [
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    persist,
    "--json",
    "--command",
    "SELECT password_verifier, updated_at FROM __admins WHERE email = 'legacy@example.test'",
  ]);
  const [stored] = JSON.parse(stdout)[0].results;
  assert.notEqual(stored.password_verifier, legacyVerifier);
  assert.equal(stored.updated_at, seeded.updated_at);
  const [format, iterations, salt, hash] = stored.password_verifier.split("$");
  assert.equal(format, "pbkdf2-sha256-pepper-v1");
  assert.equal(iterations, "10000");
  assert.equal(
    pbkdf2Sync(
      pepperedKey(password, testPasswordPepper),
      Buffer.from(salt, "base64url"),
      Number(iterations),
      32,
      "sha256",
    ).toString("base64url"),
    hash,
  );
  assert.equal(
    await verifyPassword(
      password,
      stored.password_verifier,
      testPasswordPepper,
    ),
    true,
  );
  assert.equal(
    await verifyPassword(
      "wrong password",
      stored.password_verifier,
      testPasswordPepper,
    ),
    false,
  );
});

test("short non-empty peppers work for password login and legacy upgrades", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-short-pepper-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);

  const password = randomBytes(24).toString("base64url");
  const shortPepper = "too-short";
  await seedAdmin(persist, {
    email: "pepper@example.test",
    password,
    name: "Pepper Admin",
    verifier: unpepperedPbkdf2Verifier(password),
  });
  const worker = await startLocalWorker(persist, {
    PASSWORD_PEPPER: { type: "secret_text", value: shortPepper },
  });
  try {
    const response = await worker.fetch(
      new URL("/api/collections/__admins/auth-with-password", await worker.url),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "pepper@example.test", password }),
      },
    );
    assert.equal(response.status, 200);
  } finally {
    await worker.dispose();
  }

  const { stdout } = await run("wrangler", [
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    persist,
    "--json",
    "--command",
    "SELECT password_verifier FROM __admins WHERE email = 'pepper@example.test'",
  ]);
  const [stored] = JSON.parse(stdout)[0].results;
  assert.match(stored.password_verifier, /^pbkdf2-sha256-pepper-v1\$10000\$/);
  assert.equal(
    await verifyPassword(password, stored.password_verifier, shortPepper),
    true,
  );
});

test("password login fails closed when the configured pepper is empty", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-empty-pepper-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);

  const password = randomBytes(24).toString("base64url");
  await seedAdmin(persist, {
    email: "pepper@example.test",
    password,
    name: "Pepper Admin",
    verifier: unpepperedPbkdf2Verifier(password),
  });
  const worker = await startLocalWorker(persist, {
    PASSWORD_PEPPER: { type: "secret_text", value: "" },
  });
  try {
    const login = async (email) =>
      worker.fetch(
        new URL(
          "/api/collections/__admins/auth-with-password",
          await worker.url,
        ),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        },
      );
    for (const email of ["pepper@example.test", "unknown@example.test"]) {
      const response = await login(email);
      assert.equal(response.status, 503);
      await assertError(response, "login_unavailable");
    }
  } finally {
    await worker.dispose();
  }

  const { stdout } = await run("wrangler", [
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    persist,
    "--json",
    "--command",
    "SELECT count(*) AS sessions FROM __sessions",
  ]);
  assert.equal(JSON.parse(stdout)[0].results[0].sessions, 0);
});

test("an admin can create a collection with one atomic schema save", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-collection-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);

  const invalidToken = randomBytes(32).toString("base64url");
  const credentials = {
    email: "schema@example.test",
    password: randomBytes(24).toString("base64url"),
  };
  await seedAdmin(persist, { ...credentials, name: "Schema Admin" });
  const createdFields = [
    ...builtInCatalogFields,
    { name: "title", type: "text", required: true, hidden: false },
  ];
  let competingRevision;
  const worker = await startLocalWorker(persist);
  try {
    const origin = await worker.url;
    const post = (path, body, token) =>
      worker.fetch(new URL(path, origin), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
    const login = await post(
      "/api/collections/__admins/auth-with-password",
      credentials,
    );
    assert.equal(login.status, 200);
    const { token } = await login.json();

    const path = "/api/collections";
    const get = (pathname, bearer = token) =>
      worker.fetch(new URL(pathname, origin), {
        headers: { Authorization: `Bearer ${bearer}` },
      });
    const initial = await get(path);
    assert.equal(initial.status, 200);
    assert.equal(initial.headers.get("Cache-Control"), "no-store");
    const initialCatalog = await initial.json();
    assert.equal(initialCatalog.revision, "root");
    assert.deepEqual(
      initialCatalog.collections.map(({ name, kind, isSystem }) => ({
        name,
        kind,
        isSystem,
      })),
      [
        { name: "__admins", kind: "auth", isSystem: true },
        { name: "__sessions", kind: "base", isSystem: true },
      ],
    );
    const [adminSchema, sessionsSchema] = initialCatalog.collections;
    assert.deepEqual(
      sessionsSchema.fields.map(({ name }) => name),
      [
        "id",
        "collection_name",
        "record_id",
        "token_verifier",
        "created_at",
        "expires_at",
        "revoked_at",
      ],
    );
    assert.equal(
      sessionsSchema.fields.find(({ name }) => name === "token_verifier")
        .hidden,
      true,
    );
    assert.deepEqual(sessionsSchema.indexes, []);
    assert.deepEqual(
      adminSchema.fields.map(({ name }) => name),
      [
        "id",
        "created_at",
        "updated_at",
        "email",
        "password_verifier",
        "name",
        "password",
      ],
    );
    assert.deepEqual(adminSchema.indexes, []);
    assert.deepEqual(await (await get(`${path}/__admins`)).json(), {
      revision: "root",
      collection: adminSchema,
    });
    assert.equal((await get(`${path}/missing`)).status, 404);
    assert.equal((await get(path, invalidToken)).status, 401);
    assert.equal((await get(`${path}/__admins`, invalidToken)).status, 401);

    const invalidDefinition = await post(
      path,
      {
        id: "root",
        parentRevision: "invalid revision",
        name: "__admins",
        kind: "base",
        fields: [
          { name: "one", type: "unsupported" },
          { name: "two", type: "unsupported" },
        ],
        indexes: [{}],
      },
      token,
    );
    assert.equal(invalidDefinition.status, 400);
    assert.deepEqual(
      (await assertError(invalidDefinition, "invalid_collection")).details.map(
        ({ field }) => field,
      ),
      ["id", "parentRevision", "name", "fields.0", "fields.1", "indexes.0"],
    );

    const collection = {
      id: "create-notes",
      parentRevision: "root",
      name: "notes",
      kind: "base",
      fields: [{ name: "title", type: "text", required: true, hidden: false }],
      indexes: [{ name: "idx_notes_title", fields: ["title"], unique: false }],
    };
    const created = await post(path, collection, token);
    assert.equal(created.status, 201);
    const { revision } = await created.json();
    assert.equal(revision, collection.id);
    const loaded = {
      name: collection.name,
      kind: collection.kind,
      isSystem: false,
      fields: createdFields,
      indexes: collection.indexes,
    };
    assert.deepEqual(await (await get(`${path}/notes`)).json(), {
      revision,
      collection: loaded,
    });
    assert.deepEqual(await (await get(path)).json(), {
      revision,
      collections: [adminSchema, sessionsSchema, loaded],
    });
    assert.equal((await post(path, collection, token)).status, 409);
    assert.equal(
      (
        await post(
          path,
          { ...collection, name: "reused", parentRevision: revision },
          token,
        )
      ).status,
      409,
    );
    assert.equal((await post(path, collection, invalidToken)).status, 401);
    assert.equal(
      (await post(path, { ...collection, id: "stale", name: "stale" }, token))
        .status,
      409,
    );
    assert.equal(
      (await post(path, { ...collection, name: "__admins" }, token)).status,
      400,
    );
    assert.equal(
      (
        await post(
          path,
          {
            ...collection,
            id: "index-conflict",
            parentRevision: revision,
            name: "index_conflict",
          },
          token,
        )
      ).status,
      409,
    );
    const contenders = ["projects", "tasks"];
    const competingSaves = await Promise.all(
      contenders.map((name) =>
        post(
          path,
          { id: name, parentRevision: revision, name, kind: "base" },
          token,
        ),
      ),
    );
    assert.deepEqual(
      competingSaves.map(({ status }) => status).sort(),
      [201, 409],
    );
    competingRevision =
      contenders[competingSaves.findIndex(({ status }) => status === 201)];
  } finally {
    await worker.dispose();
  }

  const { stdout } = await run("wrangler", [
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    persist,
    "--json",
    "--command",
    `SELECT
       (SELECT "notnull" FROM pragma_table_info('notes') WHERE name = 'title') AS title_required,
       (SELECT name FROM pragma_index_info('idx_notes_title')) AS indexed_field,
       (SELECT fields FROM __collections WHERE name = 'notes' AND kind = 'base') AS fields,
       (SELECT count(*) FROM __migrations) AS applied_count,
       (SELECT id FROM __migrations ORDER BY sequence DESC LIMIT 1) AS revision,
       (SELECT group_concat(name) FROM sqlite_schema WHERE type = 'table' AND name IN ('projects', 'tasks')) AS competing_table,
       (SELECT group_concat(name) FROM __collections WHERE name IN ('projects', 'tasks')) AS competing_catalog,
       (SELECT count(*) FROM sqlite_schema WHERE name IN ('stale', 'index_conflict', 'reused')) AS partial_tables,
       (SELECT count(*) FROM __collections WHERE name IN ('stale', 'index_conflict', 'reused')) AS partial_catalog`,
  ]);
  assert.deepEqual(JSON.parse(stdout)[0].results, [
    {
      title_required: 1,
      indexed_field: "title",
      fields: JSON.stringify(createdFields),
      applied_count: 2,
      revision: competingRevision,
      competing_table: competingRevision,
      competing_catalog: competingRevision,
      partial_tables: 0,
      partial_catalog: 0,
    },
  ]);
});

test("an admin can create a base record using its applied field definitions", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-record-create-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);

  const invalidToken = randomBytes(32).toString("base64url");
  const credentials = {
    email: "records@example.test",
    password: randomBytes(24).toString("base64url"),
  };
  await seedAdmin(persist, { ...credentials, name: "Records Admin" });
  const worker = await startLocalWorker(persist);
  try {
    const origin = await worker.url;
    const post = (path, body, bearer) =>
      worker.fetch(new URL(path, origin), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify(body),
      });
    const login = await post(
      "/api/collections/__admins/auth-with-password",
      credentials,
    );
    assert.equal(login.status, 200);
    const { token } = await login.json();
    assert.equal(
      (
        await post(
          "/api/collections",
          {
            id: "create-notes",
            parentRevision: "root",
            name: "notes",
            kind: "base",
            fields: [
              { name: "title", type: "text", required: true, hidden: false },
              { name: "done", type: "boolean", required: true },
              { name: "rank", type: "integer" },
              { name: "rating", type: "real" },
              { name: "email", type: "text" },
              { name: "private_note", type: "text", hidden: true },
            ],
            indexes: [
              { name: "unique_notes_title", fields: ["title"], unique: true },
            ],
          },
          token,
        )
      ).status,
      201,
    );

    const input = {
      title: "Today's note",
      done: false,
      rating: 2.5,
      email: "contact@example.test",
      private_note: "Internal",
    };
    const create = (body, bearer = token) =>
      post("/api/collections/notes/records", body, bearer);
    assert.equal((await create(input, invalidToken)).status, 401);
    const created = await create(input);
    assert.equal(created.status, 201);
    const record = await created.json();
    assert.match(record.id, /^[a-f0-9-]{36}$/);
    assert.ok(Number.isFinite(Date.parse(record.created_at)));
    assert.deepEqual(record, {
      id: record.id,
      created_at: record.created_at,
      updated_at: record.created_at,
      title: input.title,
      done: false,
      rank: null,
      rating: input.rating,
      email: input.email,
    });
    for (const invalid of [
      { ...input, title: null },
      { ...input, done: 0 },
      { ...input, rank: 1.5 },
      { ...input, id: "custom" },
      { ...input, unknown: true },
      { done: false },
    ]) {
      assert.equal((await create(invalid)).status, 400);
    }
    assert.equal((await create(input)).status, 409);
    const list = (collection, bearer = token, query = "") =>
      worker.fetch(
        new URL(`/api/collections/${collection}/records${query}`, origin),
        {
          headers: { Authorization: `Bearer ${bearer}` },
        },
      );
    const page = await list("notes");
    assert.equal(page.status, 200);
    assert.deepEqual(await page.json(), {
      page: 1,
      perPage: 25,
      totalItems: 1,
      totalPages: 1,
      items: [record],
    });
    assert.equal((await list("notes", invalidToken)).status, 401);
    const admins = await list("__admins");
    assert.equal(admins.status, 200);
    const adminPage = await admins.json();
    assert.equal(adminPage.totalItems, 1);
    assert.equal(adminPage.items[0].name, "Records Admin");
    assert.deepEqual(Object.keys(adminPage.items[0]).sort(), [
      "created_at",
      "id",
      "name",
      "updated_at",
    ]);
    assert.equal((await list("missing")).status, 404);
    assert.equal((await list("notes", token, "?page=0")).status, 400);
    assert.equal((await list("notes", token, "?perPage=101")).status, 400);
    for (const invalid of [
      "?filterField=title",
      "?filterField=rank&filterValue=%222%22",
      "?sort=title&direction=other",
      "?sort=title&sort=rank",
      "?sort=private_note",
    ]) {
      const rejected = await list("notes", token, invalid);
      assert.equal(rejected.status, 400);
      await assertError(rejected, "invalid_list_query");
    }
    for (const [collection, field] of [
      ["notes", "private_note"],
      ["__admins", "email"],
      ["__sessions", "token_verifier"],
    ]) {
      const rejected = await list(
        collection,
        token,
        `?filterField=${field}&filterValue=%22private%22`,
      );
      assert.equal(rejected.status, 400);
      await assertError(rejected, "invalid_list_query");
    }

    const second = await create({ title: "Second", done: true, rank: 10 });
    const third = await create({ title: "Third", done: true, rank: 10 });
    const last = await create({
      title: `Match "only" & %_`,
      done: true,
      rank: 20,
    });
    for (const response of [second, third, last])
      assert.equal(response.status, 201);
    const tied = [(await second.json()).id, (await third.json()).id].sort();
    const lastId = (await last.json()).id;
    const ordered = await list(
      "notes",
      token,
      "?sort=rank&direction=desc&perPage=3",
    );
    assert.equal(ordered.status, 200);
    assert.deepEqual(
      (await ordered.json()).items.map(({ id }) => id),
      [lastId, ...tied],
    );
    const first = await list(
      "notes",
      token,
      "?sort=rank&direction=asc&perPage=1",
    );
    assert.equal((await first.json()).items[0].id, record.id);
    for (const [field, value, ids] of [
      ["id", lastId, [lastId]],
      ["title", `Match "only" & %_`, [lastId]],
      ["title", `match "only" & %_`, []],
      ["done", false, [record.id]],
      ["rank", null, [record.id]],
      ["rank", 10, tied],
    ]) {
      const query = new URLSearchParams({
        filterField: field,
        filterValue: JSON.stringify(value),
        sort: "id",
        perPage: "2",
      });
      const response = await list("notes", token, `?${query}`);
      assert.equal(response.status, 200);
      const { totalItems, totalPages, items } = await response.json();
      assert.deepEqual(
        [totalItems, totalPages, items.map(({ id }) => id)],
        [ids.length, Math.ceil(ids.length / 2), ids],
      );
    }
    for (const id of [...tied, lastId]) {
      const removed = await worker.fetch(
        new URL(`/api/collections/notes/records/${id}`, origin),
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      assert.equal(removed.status, 200);
    }

    const patch = (name, body) =>
      worker.fetch(new URL(`/api/collections/${name}`, origin), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
    const readSchema = async (name) =>
      (
        await worker.fetch(new URL(`/api/collections/${name}`, origin), {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).json();
    const { collection: schema, revision } = await readSchema("notes");
    const { collection: adminSchema } = await readSchema("__admins");
    assert.equal(
      adminSchema.fields.find(({ name }) => name === "email").hidden,
      true,
    );
    const systemSave = await patch("__admins", {
      id: "change-system-visibility",
      parentRevision: revision,
      fields: adminSchema.fields.map((field) =>
        field.name === "email" ? { ...field, hidden: false } : field,
      ),
      indexes: adminSchema.indexes,
    });
    assert.equal(systemSave.status, 400);
    await assertError(systemSave, "invalid_collection");
    assert.deepEqual(await readSchema("__admins"), {
      revision,
      collection: adminSchema,
    });

    const changed = await patch("notes", {
      id: "change-visibility",
      parentRevision: revision,
      fields: schema.fields.map((field) =>
        field.name === "private_note"
          ? { ...field, hidden: false }
          : field.name === "rating"
            ? { ...field, hidden: true }
            : field,
      ),
      indexes: schema.indexes,
    });
    assert.equal(changed.status, 200);
    const {
      items: [updated],
    } = await (await list("notes")).json();
    assert.equal(updated.id, record.id);
    assert.equal(updated.private_note, input.private_note);
    assert.equal(Object.hasOwn(updated, "rating"), false);

    await t.test("an admin can view a projected record by ID", async () => {
      const view = (collection, id, bearer = token) =>
        list(collection, bearer, `/${encodeURIComponent(id)}`);
      const note = await view("notes", record.id);
      assert.equal(note.status, 200);
      assert.equal(note.headers.get("Cache-Control"), "no-store");
      assert.deepEqual(await note.json(), updated);

      const adminRecord = adminPage.items[0];
      const admin = await view("__admins", adminRecord.id);
      assert.equal(admin.status, 200);
      assert.deepEqual(await admin.json(), adminRecord);

      const denied = await view("notes", record.id, invalidToken);
      assert.equal(denied.status, 401);
      assert.equal(denied.headers.get("WWW-Authenticate"), "Bearer");

      const missing = await view("notes", "missing");
      assert.equal(missing.status, 404);
      await assertError(missing, "record_not_found");
      const unknownCollection = await view("missing", record.id);
      assert.equal(unknownCollection.status, 404);
      await assertError(unknownCollection, "collection_not_found");
    });

    const { collection: nextSchema, revision: nextRevision } =
      await readSchema("notes");
    const additions = await patch("notes", {
      id: "add-summary",
      parentRevision: nextRevision,
      fields: [
        ...nextSchema.fields.map(({ hidden: _hidden, ...field }) => field),
        { name: "summary", type: "text" },
      ],
      indexes: nextSchema.indexes,
    });
    assert.equal(additions.status, 200);
    const {
      items: [latest],
    } = await (await list("notes")).json();
    assert.equal(Object.hasOwn(latest, "rating"), false);
    assert.equal(latest.summary, null);

    await t.test("an admin can partially update a base record", async () => {
      const update = (body, { id = record.id, bearer = token } = {}) =>
        worker.fetch(new URL(`/api/collections/notes/records/${id}`, origin), {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${bearer}`,
          },
          body: JSON.stringify(body),
        });
      const response = await update({ done: true, rating: null, rank: 7 });
      assert.equal(response.status, 200);
      const changedRecord = await response.json();
      assert.ok(changedRecord.updated_at > latest.updated_at);
      assert.deepEqual(changedRecord, {
        ...latest,
        done: true,
        rank: 7,
        updated_at: changedRecord.updated_at,
      });

      const denied = await update({ done: false }, { bearer: invalidToken });
      assert.equal(denied.status, 401);
      for (const invalid of [
        {},
        { done: 0 },
        { title: null },
        { id: "custom" },
      ]) {
        assert.equal((await update(invalid)).status, 400);
      }
      const missing = await update({ done: false }, { id: "missing" });
      assert.equal(missing.status, 404);
      await assertError(missing, "record_not_found");

      assert.equal(
        (await create({ title: "Other note", done: false })).status,
        201,
      );
      assert.equal(
        (await update({ title: "Other note", done: false })).status,
        409,
      );
      const current = await list("notes", token, `/${record.id}`);
      assert.deepEqual(await current.json(), changedRecord);
    });

    await t.test("an admin can delete one base record by ID", async () => {
      const created = await create({ title: "Disposable note", done: false });
      assert.equal(created.status, 201);
      const { id } = await created.json();
      const remove = (collection, recordId, bearer = token) =>
        worker.fetch(
          new URL(`/api/collections/${collection}/records/${recordId}`, origin),
          { method: "DELETE", headers: { Authorization: `Bearer ${bearer}` } },
        );

      const results = await Promise.all([
        remove("notes", id),
        remove("notes", id),
      ]);
      assert.deepEqual(results.map(({ status }) => status).sort(), [200, 404]);
      const deleted = results.find(({ status }) => status === 200);
      assert.equal(deleted.headers.get("Cache-Control"), "no-store");
      assert.deepEqual(await deleted.envelope(), { data: null, error: null });
      const repeated = results.find(({ status }) => status === 404);
      await assertError(repeated, "record_not_found");
      assert.equal((await list("notes", token, `/${id}`)).status, 404);

      const denied = await remove("notes", record.id, invalidToken);
      assert.equal(denied.status, 401);
      assert.equal(denied.headers.get("WWW-Authenticate"), "Bearer");
      const adminId = adminPage.items[0].id;
      const missingAdmin = await remove("__admins", "missing");
      assert.equal(missingAdmin.status, 404);
      await assertError(missingAdmin, "record_not_found");
      assert.equal((await list("__admins", token, `/${adminId}`)).status, 200);

      const remaining = await (await list("notes")).json();
      assert.equal(remaining.totalItems, 2);
      assert.ok(remaining.items.some((item) => item.id === record.id));
    });
  } finally {
    await worker.dispose();
  }

  const { stdout } = await run("wrangler", [
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    persist,
    "--json",
    "--command",
    "SELECT title, done, rank, rating, private_note FROM notes ORDER BY title",
  ]);
  assert.deepEqual(JSON.parse(stdout)[0].results, [
    {
      title: "Other note",
      done: 0,
      rank: null,
      rating: null,
      private_note: null,
    },
    {
      title: "Today's note",
      done: 1,
      rank: 7,
      rating: null,
      private_note: "Internal",
    },
  ]);
});

test("an admin can provision accounts in ordinary auth collections", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-account-create-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);

  const invalidToken = randomBytes(32).toString("base64url");
  const password = ` ${randomBytes(24).toString("base64url")} `;
  const credentials = { email: "provisioner@example.test", password };
  const expectedSessions = [];
  await seedAdmin(persist, { ...credentials, name: "Provisioner" });
  const worker = await startLocalWorker(persist);
  try {
    const origin = await worker.url;
    const post = (path, body, bearer) =>
      worker.fetch(new URL(`/api/collections${path}`, origin), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify(body),
      });
    const login = await post("/__admins/auth-with-password", credentials);
    assert.equal(login.status, 200);
    const { token } = await login.json();
    let parentRevision = "root";
    for (const name of ["members", "partners"]) {
      const created = await post(
        "",
        {
          id: name,
          parentRevision,
          name,
          kind: "auth",
          fields: [
            { name: "active", type: "boolean", required: true },
            { name: "internal_note", type: "text", hidden: true },
            { name: "nickname", type: "text" },
            {
              name: "email",
              type: "text",
              required: true,
              checks: { maxLength: 24 },
            },
          ],
        },
        token,
      );
      assert.equal(created.status, 201);
      parentRevision = name;
    }

    const input = {
      email: "  Member@Example.test  ",
      password,
      active: false,
      internal_note: "Internal",
    };
    const account = await post("/members/records", input, token);
    assert.equal(account.status, 201);
    const member = await account.json();
    const membersPath = "/api/collections/members";
    const adminHeaders = { Authorization: `Bearer ${token}` };
    const catalog = await worker.fetch(new URL(membersPath, origin), {
      headers: adminHeaders,
    });
    assert.equal(catalog.status, 200);
    const definition = await catalog.json();
    const policyChange = await worker.fetch(new URL(membersPath, origin), {
      method: "PATCH",
      headers: { ...adminHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "change-members-password-policy",
        parentRevision: definition.revision,
        fields: definition.collection.fields.map((field) =>
          field.name === "password"
            ? { ...field, checks: { minLength: 12, maxLength: 24 } }
            : field,
        ),
        indexes: definition.collection.indexes,
      }),
    });
    assert.equal(policyChange.status, 200);
    parentRevision = (await policyChange.json()).revision;
    const invalidNewPassword = await post(
      "/members/records",
      { ...input, password: "a".repeat(25) },
      token,
    );
    assert.equal(invalidNewPassword.status, 400);
    await assertError(invalidNewPassword, "invalid_credentials");
    const longEmail = "longer-member@example.test";
    const invalidEmail = await post(
      "/members/records",
      { ...input, email: longEmail },
      token,
    );
    assert.equal(invalidEmail.status, 400);
    await assertError(invalidEmail, "invalid_credentials");
    const invalidEmailChange = await worker.fetch(
      new URL(`/api/collections/members/records/${member.id}`, origin),
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ email: longEmail }),
      },
    );
    assert.equal(invalidEmailChange.status, 400);
    await assertError(invalidEmailChange, "invalid_record");
    assert.match(member.id, /^[a-f0-9-]{36}$/);
    assert.ok(Number.isFinite(Date.parse(member.created_at)));
    assert.deepEqual(member, {
      id: member.id,
      created_at: member.created_at,
      updated_at: member.created_at,
      active: false,
      nickname: null,
    });
    assert.equal(
      (
        await post(
          "/members/records",
          { ...input, email: "member@example.test", password: "a".repeat(12) },
          token,
        )
      ).status,
      409,
    );
    const partnerPassword = randomBytes(24).toString("base64url");
    const partnerResponse = await post(
      "/partners/records",
      { ...input, password: partnerPassword },
      token,
    );
    assert.equal(partnerResponse.status, 201);
    const partner = await partnerResponse.json();
    assert.notEqual(partner.id, member.id);

    assert.equal(
      (await post("/members/records", input, invalidToken)).status,
      401,
    );
    for (const invalid of [
      { ...input, password: "short" },
      { ...input, active: null },
      { ...input, password_verifier: "provided" },
    ]) {
      assert.equal(
        (await post("/members/records", invalid, token)).status,
        400,
      );
    }

    const accountTokens = new Map();
    const rememberSession = (name, record, session) => {
      expectedSessions.push({
        collection_name: name,
        record_id: record.id,
        expires_at: session.expiresAt,
        token_verifier: createHash("sha256")
          .update(session.token)
          .digest("hex"),
      });
    };
    await t.test(
      "ordinary login issues a session scoped to the account collection",
      async () => {
        const signIn = (collection, submittedPassword, email = input.email) =>
          post(`/${collection}/auth-with-password`, {
            email,
            password: submittedPassword,
          });
        for (const [name, record, accountPassword] of [
          ["members", member, password],
          ["partners", partner, partnerPassword],
        ]) {
          const response = await signIn(name, accountPassword);
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("Cache-Control"), "no-store");
          const session = await response.json();
          assert.deepEqual(Object.keys(session).sort(), ["expiresAt", "token"]);
          assert.equal(typeof session.token, "string");
          assert.equal(session.token.length, 43);
          assert.equal(isCanonicalTimestamp(session.expiresAt), true);
          assert.ok(Date.parse(session.expiresAt) > Date.now());
          accountTokens.set(name, session.token);
          rememberSession(name, record, session);

          for (const pathname of [
            "",
            `/${name}/records`,
            "/__admins/auth/me",
          ]) {
            const denied = await worker.fetch(
              new URL(`/api/collections${pathname}`, origin),
              {
                headers: { Authorization: `Bearer ${session.token}` },
              },
            );
            assert.equal(denied.status, 401);
          }
          assert.equal(
            (await post(`/${name}/records`, input, session.token)).status,
            401,
          );
        }
        const rejected = await signIn("partners", password);
        assert.equal(rejected.status, 401);
        const rejectedError = await assertError(
          rejected,
          "invalid_credentials",
        );
        assert.equal(rejectedError.details, undefined);
        const unknown = await signIn(
          "members",
          password,
          "unknown@example.test",
        );
        assert.equal(unknown.status, 401);
        assert.deepEqual(
          await assertError(unknown, "invalid_credentials"),
          rejectedError,
        );
        assert.equal((await signIn("missing", password)).status, 404);
        assert.equal((await signIn("members", "short")).status, 401);
      },
    );

    await t.test(
      "an admin can list and view projected auth records",
      async () => {
        const get = (path, bearer = token) =>
          worker.fetch(
            new URL(`/api/collections/members/records${path}`, origin),
            { headers: { Authorization: `Bearer ${bearer}` } },
          );
        const page = await get("?perPage=1");
        assert.equal(page.status, 200);
        assert.deepEqual(await page.json(), {
          page: 1,
          perPage: 1,
          totalItems: 1,
          totalPages: 1,
          items: [member],
        });
        const next = await get("?page=2&perPage=1");
        assert.equal(next.status, 200);
        assert.deepEqual(await next.json(), {
          page: 2,
          perPage: 1,
          totalItems: 1,
          totalPages: 1,
          items: [],
        });
        const account = await get(`/${member.id}`);
        assert.equal(account.status, 200);
        assert.deepEqual(await account.json(), member);
        const missing = await get(`/${partner.id}`);
        assert.equal(missing.status, 404);
        await assertError(missing, "record_not_found");
        assert.equal((await get("", accountTokens.get("members"))).status, 401);
        assert.equal(
          (await get(`/${member.id}`, accountTokens.get("members"))).status,
          401,
        );
      },
    );

    await t.test(
      "ordinary accounts can read their own projected record",
      async () => {
        const me = (name, bearer) =>
          worker.fetch(new URL(`/api/collections/${name}/auth/me`, origin), {
            headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
          });
        for (const [name, record] of [
          ["members", member],
          ["partners", partner],
        ]) {
          const response = await me(name, accountTokens.get(name));
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("Cache-Control"), "no-store");
          assert.deepEqual(await response.json(), record);
        }
        for (const bearer of [
          undefined,
          token,
          invalidToken,
          accountTokens.get("partners"),
        ]) {
          const denied = await me("members", bearer);
          assert.equal(denied.status, 401);
          assert.equal(denied.headers.get("WWW-Authenticate"), "Bearer");
        }
        const missing = await me("missing", accountTokens.get("members"));
        assert.equal(missing.status, 404);
        await assertError(missing, "collection_not_found");
      },
    );

    await t.test(
      "ordinary logout revokes only the submitted session",
      async () => {
        const current = accountTokens.get("members");
        const login = await post("/members/auth-with-password", {
          email: input.email,
          password,
        });
        assert.equal(login.status, 200);
        const other = await login.json();
        rememberSession("members", member, other);

        const logout = (name, bearer) =>
          post(`/${name}/auth/logout`, undefined, bearer);
        const me = (name, bearer) =>
          worker.fetch(new URL(`/api/collections/${name}/auth/me`, origin), {
            headers: { Authorization: `Bearer ${bearer}` },
          });
        const responses = await Promise.all([
          logout("members", current),
          logout("members", current),
        ]);
        assert.deepEqual(
          responses.map(({ status }) => status).sort(),
          [200, 401],
        );
        const revoked = responses.find(({ status }) => status === 200);
        assert.equal(revoked.headers.get("Cache-Control"), "no-store");
        assert.deepEqual(await revoked.envelope(), { data: null, error: null });
        assert.equal((await me("members", current)).status, 401);
        assert.equal((await logout("partners", other.token)).status, 401);
        assert.equal((await logout("members", token)).status, 401);
        assert.equal((await logout("members")).status, 401);
        assert.equal((await logout("missing", other.token)).status, 404);
        const stillAuthorized = await me("members", other.token);
        assert.equal(stillAuthorized.status, 200);
        assert.deepEqual(await stillAuthorized.json(), member);
        assert.equal(
          (await me("partners", accountTokens.get("partners"))).status,
          200,
        );
      },
    );

    await t.test("auth session routes reject base collections", async () => {
      const base = await post(
        "",
        {
          id: "contacts",
          parentRevision,
          name: "contacts",
          kind: "base",
          fields: [
            { name: "email", type: "text" },
            { name: "password_verifier", type: "text" },
          ],
        },
        token,
      );
      assert.equal(base.status, 201);
      const ordinaryToken = accountTokens.get("partners");
      for (const response of [
        await post("/contacts/auth-with-password", credentials),
        await worker.fetch(
          new URL("/api/collections/contacts/auth/me", origin),
          {
            headers: { Authorization: `Bearer ${ordinaryToken}` },
          },
        ),
        await post("/contacts/auth/logout", undefined, ordinaryToken),
      ]) {
        assert.equal(response.status, 404);
        await assertError(response, "collection_not_found");
      }
    });
  } finally {
    await worker.dispose();
  }

  const { stdout } = await run("wrangler", [
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    persist,
    "--json",
    "--command",
    `SELECT email, password_verifier, internal_note FROM members;
     SELECT collection_name, record_id, created_at, expires_at, token_verifier
     FROM __sessions WHERE collection_name IN ('members', 'partners') ORDER BY collection_name`,
  ]);
  const [{ results }, { results: sessions }] = JSON.parse(stdout);
  assert.equal(results.length, 1);
  const [stored] = results;
  assert.equal(stored.email, "member@example.test");
  assert.equal(stored.internal_note, "Internal");
  assert.ok(
    await verifyPassword(
      password,
      stored.password_verifier,
      testPasswordPepper,
    ),
  );
  assert.equal(sessions.length, expectedSessions.length);
  for (const {
    token_verifier: expectedVerifier,
    ...expected
  } of expectedSessions) {
    const storedSession = sessions.find(
      ({ token_verifier: verifier }) => verifier === expectedVerifier,
    );
    assert.ok(storedSession);
    assert.equal(storedSession.collection_name, expected.collection_name);
    assert.equal(storedSession.record_id, expected.record_id);
    assert.equal(storedSession.expires_at, expected.expires_at);
    assert.equal(isCanonicalTimestamp(storedSession.created_at), true);
    assert.equal(
      Date.parse(storedSession.expires_at) -
        Date.parse(storedSession.created_at),
      3_600_000,
    );
  }
});

test("a schema save adds fields and indexes without changing existing records", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-schema-update-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);

  const invalidToken = randomBytes(32).toString("base64url");
  const credentials = {
    email: "schema-editor@example.test",
    password: randomBytes(24).toString("base64url"),
  };
  await seedAdmin(persist, { ...credentials, name: "Schema Editor" });
  const title = { name: "title", type: "text", required: true, hidden: false };
  const oldIndex = { name: "idx_notes_created", fields: ["created_at"] };
  const memberName = {
    name: "display_name",
    type: "text",
    required: true,
    hidden: false,
  };
  const memberNickname = { name: "nickname", type: "text", hidden: true };
  const memberIndex = {
    name: "idx_members_display",
    fields: ["display_name"],
  };
  const send = async (worker, method, path, body, token) =>
    worker.fetch(new URL(path, await worker.url), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });

  const adminWorker = await startLocalWorker(persist);
  let token;
  try {
    const login = await send(
      adminWorker,
      "POST",
      "/api/collections/__admins/auth-with-password",
      credentials,
    );
    assert.equal(login.status, 200);
    ({ token } = await login.json());
    const createCollection = (body) =>
      send(adminWorker, "POST", "/api/collections", body, token);
    assert.equal(
      (
        await createCollection({
          id: "create-members",
          parentRevision: "root",
          name: "members",
          kind: "auth",
          fields: [memberName],
          indexes: [],
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await createCollection({
          id: "create-notes",
          parentRevision: "create-members",
          name: "notes",
          kind: "base",
          fields: [title],
          indexes: [oldIndex],
        })
      ).status,
      201,
    );
  } finally {
    await adminWorker.dispose();
  }

  const query = (command) =>
    run("wrangler", [
      "d1",
      "execute",
      "DB",
      "--local",
      "--persist-to",
      persist,
      "--json",
      "--command",
      command,
    ]);
  await query(`INSERT INTO notes (id, created_at, updated_at, title) VALUES
    ('one', '2026-01-01', '2026-01-01', 'Shared'),
    ('two', '2026-01-01', '2026-01-01', 'Shared')`);
  await query(`INSERT INTO members
    (id, created_at, updated_at, email, password_verifier, display_name)
    VALUES ('member-one', '2026-01-01', '2026-01-01',
      'member@example.test', 'verifier', 'Member')`);

  const worker = await startLocalWorker(persist);
  try {
    for (const [page, expected] of [
      [1, ["one"]],
      [2, ["two"]],
      [3, []],
    ]) {
      const response = await worker.fetch(
        new URL(
          `/api/collections/notes/records?page=${page}&perPage=1`,
          await worker.url,
        ),
        { headers: { Authorization: `Bearer ${token}` } },
      );
      assert.equal(response.status, 200);
      const listing = await response.json();
      assert.equal(listing.page, page);
      assert.equal(listing.perPage, 1);
      assert.equal(listing.totalItems, 2);
      assert.equal(listing.totalPages, 2);
      assert.deepEqual(
        listing.items.map((row) => row.id),
        expected,
      );
    }
    const body = { name: "body", type: "text", hidden: false };
    const titleIndex = { name: "idx_notes_title", fields: ["title"] };
    const update = {
      id: "edit-notes",
      parentRevision: "create-notes",
      fields: [...builtInCatalogFields, title, body],
      indexes: [oldIndex, titleIndex],
    };
    const patch = (definition, bearer = token) =>
      send(worker, "PATCH", "/api/collections/notes", definition, bearer);

    assert.equal(
      (
        await patch({
          ...update,
          indexes: [oldIndex, { ...titleIndex, unique: true }],
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await patch({
          ...update,
          fields: [...builtInCatalogFields, title, { ...body, required: true }],
        })
      ).status,
      400,
    );
    assert.equal(
      (await patch({ ...update, indexes: [titleIndex] })).status,
      400,
    );
    assert.equal(
      (
        await patch({
          ...update,
          fields: update.fields.filter(({ name }) => name !== "id"),
        })
      ).status,
      400,
    );
    assert.equal((await patch(update, invalidToken)).status, 401);
    const saved = await patch(update);
    assert.equal(saved.status, 200);
    const result = await saved.json();
    assert.equal(result.revision, "edit-notes");
    assert.deepEqual(result.collection, {
      name: "notes",
      kind: "base",
      fields: [...builtInCatalogFields, title, { ...body, required: false }],
      indexes: [
        { ...oldIndex, unique: false },
        { ...titleIndex, unique: false },
      ],
    });
    assert.equal((await patch(update)).status, 409);

    const authUpdate = {
      id: "edit-members",
      parentRevision: "edit-notes",
      fields: [...authCatalogFields, memberName, memberNickname],
      indexes: [memberIndex],
    };
    const patchMembers = (definition, bearer = token) =>
      send(worker, "PATCH", "/api/collections/members", definition, bearer);
    assert.equal(
      (
        await patchMembers({
          ...authUpdate,
          fields: [
            ...authCatalogFields,
            memberName,
            { name: "password", type: "text" },
          ],
        })
      ).status,
      400,
    );
    for (const removed of ["id", "email", "password_verifier", "password"]) {
      assert.equal(
        (
          await patchMembers({
            ...authUpdate,
            fields: authUpdate.fields.filter(({ name }) => name !== removed),
          })
        ).status,
        400,
      );
    }
    const savedMembers = await patchMembers(authUpdate);
    assert.equal(savedMembers.status, 200);
    const membersResult = await savedMembers.json();
    assert.equal(membersResult.revision, "edit-members");
    assert.deepEqual(membersResult.collection, {
      name: "members",
      kind: "auth",
      fields: [
        ...authCatalogFields,
        memberName,
        { ...memberNickname, required: false },
      ],
      indexes: [{ ...memberIndex, unique: false }],
    });

    const exportSchema = async (bearer) =>
      worker.fetch(
        new URL("/api/collections?format=snapshot", await worker.url),
        {
          headers: { Authorization: `Bearer ${bearer}` },
        },
      );
    assert.equal((await exportSchema(invalidToken)).status, 401);
    const exported = await exportSchema(token);
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get("Cache-Control"), "no-store");
    const snapshot = await exported.json();
    assert.deepEqual(snapshot, {
      version: 1,
      collections: [membersResult.collection, result.collection],
    });
    assert.deepEqual(await (await exportSchema(token)).json(), snapshot);
  } finally {
    await worker.dispose();
  }

  const { stdout } = await query(`SELECT id, title, body,
    (SELECT name FROM pragma_index_info('idx_notes_title')) AS indexed_field,
    (SELECT "unique" FROM pragma_index_list('notes') WHERE name = 'idx_notes_title') AS index_unique,
    (SELECT count(*) FROM __migrations) AS applies
    FROM notes ORDER BY id`);
  assert.deepEqual(JSON.parse(stdout)[0].results, [
    {
      id: "one",
      title: "Shared",
      body: null,
      indexed_field: "title",
      index_unique: 0,
      applies: 4,
    },
    {
      id: "two",
      title: "Shared",
      body: null,
      indexed_field: "title",
      index_unique: 0,
      applies: 4,
    },
  ]);
  const { stdout: memberStdout } = await query(
    `SELECT id, email, display_name, nickname FROM members`,
  );
  assert.deepEqual(JSON.parse(memberStdout)[0].results, [
    {
      id: "member-one",
      email: "member@example.test",
      display_name: "Member",
      nickname: null,
    },
  ]);
});

test("managed catalog fields protect storage columns and drop removed application fields", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-field-removal-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);
  const credentials = {
    email: "fields@example.test",
    password: randomBytes(24).toString("base64url"),
  };
  await seedAdmin(persist, { ...credentials, name: "Field Admin" });
  const worker = await startLocalWorker(persist);
  try {
    const origin = await worker.url;
    const send = (method, pathname, body, bearer) =>
      worker.fetch(new URL(pathname, origin), {
        method,
        headers: {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const login = await send(
      "POST",
      "/api/collections/__admins/auth-with-password",
      credentials,
    );
    assert.equal(login.status, 200);
    const { token } = await login.json();
    assert.deepEqual(
      (
        await (
          await send("GET", "/api/collections/__admins", undefined, token)
        ).json()
      ).collection.fields,
      adminCatalogFields,
    );

    const title = {
      name: "title",
      type: "text",
      required: true,
      hidden: false,
      default: "Keep",
      description: "Title of the note.",
      checks: { minLength: 3 },
    };
    const obsolete = {
      name: "obsolete",
      type: "text",
      required: false,
      hidden: false,
    };
    const notesCreate = await send(
      "POST",
      "/api/collections",
      {
        id: "create-notes",
        parentRevision: "root",
        name: "notes",
        kind: "base",
        fields: [title, obsolete],
        indexes: [
          {
            name: "idx_notes_obsolete",
            fields: ["obsolete"],
            unique: false,
          },
        ],
      },
      token,
    );
    assert.equal(notesCreate.status, 201);
    const notes = (await notesCreate.json()).collection;
    assert.deepEqual(notes.fields, [...builtInCatalogFields, title, obsolete]);

    const recordResponse = await send(
      "POST",
      "/api/collections/notes/records",
      { obsolete: "old" },
      token,
    );
    assert.equal(recordResponse.status, 201);
    const record = await recordResponse.json();
    assert.equal(record.title, "Keep");
    assert.equal(record.created_at, record.updated_at);

    for (const [index, fields] of [
      notes.fields.filter(({ name }) => name !== "id"),
      notes.fields.map((field) =>
        field.name === "id" ? { ...field, required: false } : field,
      ),
      notes.fields.map((field) =>
        field.name === "created_at" ? { ...field, type: "integer" } : field,
      ),
    ].entries()) {
      const response = await send(
        "PATCH",
        "/api/collections/notes",
        {
          id: `reject-notes-${index}`,
          parentRevision: "create-notes",
          fields,
          indexes: notes.indexes,
        },
        token,
      );
      assert.equal(response.status, 400);
      await assertError(response, "invalid_collection");
    }

    const saveRule = await send(
      "PATCH",
      "/api/collections/notes",
      {
        id: "timestamp-rule",
        parentRevision: "create-notes",
        fields: notes.fields,
        indexes: notes.indexes,
        rules: { list: "@record.updated_at is not null" },
      },
      token,
    );
    assert.equal(saveRule.status, 200);
    const removal = {
      id: "drop-obsolete",
      parentRevision: "timestamp-rule",
      fields: notes.fields.filter(
        ({ name }) => !["obsolete", "created_at", "updated_at"].includes(name),
      ),
      indexes: [],
    };
    const blocked = await send(
      "PATCH",
      "/api/collections/notes",
      removal,
      token,
    );
    assert.equal(blocked.status, 400);
    assert.equal(
      typeof (await assertError(blocked, "invalid_rule")).offset,
      "number",
    );
    const dropObsolete = await send(
      "PATCH",
      "/api/collections/notes",
      {
        ...removal,
        rules: { list: null },
      },
      token,
    );
    assert.equal(dropObsolete.status, 200);
    assert.deepEqual((await dropObsolete.json()).collection, {
      name: "notes",
      kind: "base",
      fields: [builtInCatalogFields[0], title],
      indexes: [],
    });
    const survivingNote = await send(
      "GET",
      `/api/collections/notes/records/${record.id}`,
      undefined,
      token,
    );
    assert.equal(survivingNote.status, 200);
    const viewedNote = await survivingNote.json();
    assert.deepEqual(viewedNote, { id: record.id, title: "Keep" });
    const notesPath = "/api/collections/notes/records";
    const invalid = await send(
      "PATCH",
      `${notesPath}/${record.id}`,
      { title: "x" },
      token,
    );
    assert.equal(invalid.status, 400);
    const updated = await send(
      "PATCH",
      `${notesPath}/${record.id}`,
      { title: "Updated" },
      token,
    );
    assert.equal(updated.status, 200);
    assert.deepEqual(await updated.json(), { id: record.id, title: "Updated" });
    const second = await send("POST", notesPath, {}, token);
    assert.equal(second.status, 201);
    const secondNote = await second.json();
    assert.deepEqual(secondNote, { id: secondNote.id, title: "Keep" });
    const listed = await send("GET", notesPath, undefined, token);
    assert.equal(listed.status, 200);
    assert.deepEqual(
      (await listed.json()).items.map(({ id }) => id),
      [record.id, secondNote.id].sort(),
    );
    assert.equal(
      (
        await send(
          "POST",
          "/api/collections/notes/records",
          { title: "Rejected", obsolete: "stale" },
          token,
        )
      ).status,
      400,
    );
    const snapshotPath = "/api/collections?format=snapshot";
    const snapshot = await (
      await send("GET", snapshotPath, undefined, token)
    ).json();
    assert.equal(snapshot.version, 1);
    const copy = { ...snapshot.collections[0], name: "notes_copy" };
    const imported = await send(
      "POST",
      snapshotPath,
      {
        id: "copy-notes",
        parentRevision: "drop-obsolete",
        snapshot: { ...snapshot, collections: [copy] },
      },
      token,
    );
    assert.equal(imported.status, 200);
    const createdCopy = await send(
      "POST",
      "/api/collections/notes_copy/records",
      {},
      token,
    );
    assert.equal(createdCopy.status, 201);
    const copiedNote = await createdCopy.json();
    assert.deepEqual(copiedNote, { id: copiedNote.id, title: "Keep" });

    const displayName = {
      name: "display_name",
      type: "text",
      required: false,
      hidden: false,
    };
    const nickname = {
      name: "nickname",
      type: "text",
      required: false,
      hidden: false,
    };
    const membersCreate = await send(
      "POST",
      "/api/collections",
      {
        id: "create-members",
        parentRevision: "copy-notes",
        name: "members",
        kind: "auth",
        fields: [displayName, nickname],
        indexes: [
          {
            name: "idx_members_nickname",
            fields: ["nickname"],
            unique: false,
          },
        ],
      },
      token,
    );
    assert.equal(membersCreate.status, 201);
    const members = (await membersCreate.json()).collection;
    assert.deepEqual(members.fields, [
      ...authCatalogFields,
      displayName,
      nickname,
    ]);
    const memberResponse = await send(
      "POST",
      "/api/collections/members/records",
      {
        email: "member@example.test",
        password: credentials.password,
        display_name: "Member",
        nickname: "Nick",
      },
      token,
    );
    assert.equal(memberResponse.status, 201);
    const member = await memberResponse.json();
    assert.equal(member.display_name, "Member");
    assert.equal(member.nickname, "Nick");

    for (const [index, name] of [
      "id",
      "email",
      "password_verifier",
      "password",
    ].entries()) {
      const response = await send(
        "PATCH",
        "/api/collections/members",
        {
          id: `reject-members-${index}`,
          parentRevision: "create-members",
          fields: members.fields.filter((field) => field.name !== name),
          indexes: members.indexes,
        },
        token,
      );
      assert.equal(response.status, 400);
      await assertError(response, "invalid_collection");
    }
    assert.equal(
      (
        await send(
          "PATCH",
          "/api/collections/members",
          {
            id: "reject-members-email",
            parentRevision: "create-members",
            fields: members.fields.map((field) =>
              field.name === "email" ? { ...field, required: false } : field,
            ),
            indexes: members.indexes,
          },
          token,
        )
      ).status,
      400,
    );

    const dropNickname = await send(
      "PATCH",
      "/api/collections/members",
      {
        id: "drop-nickname",
        parentRevision: "create-members",
        fields: members.fields.filter(
          ({ name }) =>
            !["nickname", "created_at", "updated_at"].includes(name),
        ),
        indexes: [],
      },
      token,
    );
    assert.equal(dropNickname.status, 200);
    assert.deepEqual((await dropNickname.json()).collection, {
      name: "members",
      kind: "auth",
      fields: [
        ...authCatalogFields.filter(({ generated }) => !generated),
        displayName,
      ],
      indexes: [],
    });
    const survivingMember = await send(
      "GET",
      `/api/collections/members/records/${member.id}`,
      undefined,
      token,
    );
    assert.equal(survivingMember.status, 200);
    const viewedMember = await survivingMember.json();
    assert.deepEqual(viewedMember, { id: member.id, display_name: "Member" });
    const memberLogin = await send(
      "POST",
      "/api/collections/members/auth-with-password",
      {
        email: "member@example.test",
        password: credentials.password,
      },
    );
    assert.equal(memberLogin.status, 200);
    const me = await send(
      "GET",
      "/api/collections/members/auth/me",
      undefined,
      (await memberLogin.json()).token,
    );
    assert.equal(me.status, 200);
    assert.deepEqual(await me.json(), viewedMember);
  } finally {
    await worker.dispose();
  }

  const { stdout } = await run("wrangler", [
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    persist,
    "--json",
    "--command",
    `SELECT
      (SELECT group_concat(name) FROM pragma_table_info('notes')) AS note_columns,
      (SELECT group_concat(name) FROM pragma_table_info('members')) AS member_columns,
      (SELECT count(*) FROM sqlite_schema WHERE type = 'index'
        AND name IN ('idx_notes_obsolete', 'idx_members_nickname')) AS indexes,
       (SELECT count(*) FROM notes) AS notes_count,
      (SELECT display_name FROM members) AS member_name`,
  ]);
  assert.deepEqual(JSON.parse(stdout)[0].results, [
    {
      note_columns: "id,title",
      member_columns: "id,email,password_verifier,display_name",
      indexes: 0,
      notes_count: 2,
      member_name: "Member",
    },
  ]);
});

test("single-record relations use source write rules and apply foreign-key delete policies", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-relations-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);
  const credentials = {
    email: "relations@example.test",
    password: randomBytes(18).toString("base64url"),
  };
  await seedAdmin(persist, { ...credentials, name: "Relation Admin" });
  const worker = await startLocalWorker(persist);
  t.after(() => worker.dispose());
  const origin = await worker.url;
  const send = (method, path, body, token) =>
    worker.fetch(new URL(`/api/collections${path}`, origin), {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const login = await send("POST", "/__admins/auth-with-password", credentials);
  assert.equal(login.status, 200);
  const { token } = await login.json();

  const definition = {
    id: "create-posts",
    parentRevision: "root",
    name: "posts",
    kind: "base",
    fields: [
      { name: "title", type: "text" },
      { name: "author", type: "relation", target: "members" },
    ],
    indexes: [{ name: "idx_posts_author", fields: ["author"] }],
  };
  const missing = await send("POST", "", definition, token);
  assert.equal(missing.status, 400);
  assert.equal(
    (await assertError(missing, "invalid_collection")).details[0].code,
    "invalid_relation_target",
  );

  const membersResponse = await send(
    "POST",
    "",
    {
      id: "create-members",
      parentRevision: "root",
      name: "members",
      kind: "auth",
      fields: [{ name: "role", type: "text", default: "reader" }],
    },
    token,
  );
  assert.equal(membersResponse.status, 201);
  const members = (await membersResponse.json()).collection;
  const postsResponse = await send(
    "POST",
    "",
    {
      ...definition,
      parentRevision: "create-members",
    },
    token,
  );
  assert.equal(postsResponse.status, 201);
  const posts = (await postsResponse.json()).collection;

  const patchSchema = (name, collection, id, parentRevision, rules) =>
    send(
      "PATCH",
      `/${name}`,
      {
        id,
        parentRevision,
        fields: collection.fields,
        indexes: collection.indexes,
        rules,
      },
      token,
    );
  assert.equal(
    (
      await patchSchema("members", members, "member-delete", "create-posts", {
        delete: '@auth.collection = "members" && @record.id = @auth.id',
        update:
          '@auth.collection = "members" && @record.id = @auth.id && !@new.role:changed',
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await patchSchema("posts", posts, "post-writes", "member-delete", {
        create:
          '@auth.collection = "members" && @new.author.id = @auth.id && starts_with(@new.title, "Linked")',
        update: '@auth.collection = "members"',
        view: '@auth.members.role = "editor" && @record.author.id = @auth.id && length(@record.title) <= 6',
        list: '@auth.role = "editor"',
      })
    ).status,
    200,
  );

  const createMember = async (email) => {
    const body = { email, password: credentials.password };
    const created = await send("POST", "/members/records", body, token);
    assert.equal(created.status, 201);
    const { id } = await created.json();
    const signedIn = await send("POST", "/members/auth-with-password", body);
    assert.equal(signedIn.status, 200);
    return { id, token: (await signedIn.json()).token };
  };
  const alice = await createMember("alice@example.test");
  const bob = await createMember("bob@example.test");
  const createPost = (author, bearer = alice.token) =>
    send("POST", "/posts/records", { title: "Linked", author }, bearer);
  const alicePath = `/members/records/${alice.id}`;
  const lockedView = await send("GET", alicePath, undefined, alice.token);
  assert.equal(lockedView.status, 401);
  await assertError(lockedView, "unauthorized");

  const linked = await createPost(alice.id);
  assert.equal(linked.status, 201);
  const post = await linked.json();
  assert.equal(post.author, alice.id);
  const postPath = `/posts/records/${post.id}`;
  const readPost = (bearer) => send("GET", postPath, undefined, bearer);
  const setRole = (role, bearer = token) =>
    send("PATCH", alicePath, { role }, bearer);
  assert.equal((await readPost(alice.token)).status, 404);
  assert.equal((await setRole("editor", alice.token)).status, 404);
  assert.equal((await setRole("editor")).status, 200);
  assert.equal((await readPost(alice.token)).status, 200);
  const listAsEditor = await send(
    "GET",
    "/posts/records",
    undefined,
    alice.token,
  );
  assert.equal(listAsEditor.status, 200);
  assert.deepEqual(
    (await listAsEditor.json()).items.map(({ id }) => id),
    [post.id],
  );
  assert.equal((await readPost(bob.token)).status, 404);
  assert.equal((await readPost()).status, 404);
  assert.equal((await setRole("reader")).status, 200);
  assert.equal((await readPost(alice.token)).status, 404);
  for (const bearer of [alice.token, undefined]) {
    const list = await send("GET", "/posts/records", undefined, bearer);
    assert.equal(list.status, 200);
    assert.equal((await list.json()).totalItems, 0);
  }
  assert.equal(
    (
      await send(
        "POST",
        "/posts/records",
        {
          title: "Wrong prefix",
          author: alice.id,
        },
        alice.token,
      )
    ).status,
    401,
  );
  const hideRole = await patchSchema(
    "members",
    {
      ...members,
      fields: members.fields.map((field) =>
        field.name === "role" ? { ...field, hidden: true } : field,
      ),
    },
    "hide-role",
    "post-writes",
  );
  assert.equal(hideRole.status, 400);
  assert.deepEqual(
    (await assertError(hideRole, "invalid_rule")).details.map(
      ({ field }) => field,
    ),
    ["posts.rules.list", "posts.rules.view"],
  );
  for (const author of [bob.id, randomUUID()]) {
    const denied = await createPost(author);
    assert.equal(denied.status, 401);
    await assertError(denied, "unauthorized");
  }

  const nonexistent = await createPost(randomUUID(), token);
  assert.equal(nonexistent.status, 400);
  const referenceError = await assertError(nonexistent, "invalid_record");
  assert.deepEqual(referenceError.details, [
    { field: "author", code: "invalid_reference" },
  ]);

  const deniedDelete = await send("DELETE", alicePath, undefined, token);
  assert.equal(deniedDelete.status, 409);
  await assertError(deniedDelete, "relation_conflict");
  const relinked = await send(
    "PATCH",
    postPath,
    { author: bob.id },
    alice.token,
  );
  assert.equal(relinked.status, 200);
  assert.equal((await relinked.json()).author, bob.id);
  const missingUpdate = await send(
    "PATCH",
    postPath,
    { author: randomUUID() },
    alice.token,
  );
  assert.equal(missingUpdate.status, 400);
  assert.deepEqual(
    await assertError(missingUpdate, "invalid_record"),
    referenceError,
  );
  const update = await send("PATCH", postPath, { title: "Edited" }, bob.token);
  assert.equal(update.status, 200);
  assert.equal((await update.json()).author, bob.id);
  const cleared = await send("PATCH", postPath, { author: null }, alice.token);
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).author, null);
  assert.equal((await send("DELETE", alicePath, undefined, token)).status, 200);

  const [raceLink, raceDelete] = await Promise.all([
    createPost(bob.id, token),
    send("DELETE", `/members/records/${bob.id}`, undefined, token),
  ]);
  if (raceLink.status === 201) {
    assert.equal(raceDelete.status, 409);
    await assertError(raceDelete, "relation_conflict");
  } else {
    assert.equal(raceLink.status, 400);
    assert.equal(raceDelete.status, 200);
    assert.deepEqual(
      await assertError(raceLink, "invalid_record"),
      referenceError,
    );
  }

  const reviewer = {
    name: "reviewer",
    type: "relation",
    target: "members",
    onDelete: "setNull",
  };
  const addReviewer = (field) =>
    patchSchema(
      "posts",
      { ...posts, fields: [...posts.fields, field] },
      "add-reviewer",
      "post-writes",
    );
  assert.equal(
    (await addReviewer({ ...reviewer, required: true })).status,
    400,
  );
  const added = await addReviewer(reviewer);
  assert.equal(added.status, 200);
  const postWithReviewer = await send("GET", postPath, undefined, token);
  assert.equal((await postWithReviewer.json()).reviewer, null);
  const charlie = await createMember("charlie@example.test");
  const reviewed = await send(
    "PATCH",
    postPath,
    { reviewer: charlie.id },
    token,
  );
  assert.equal(reviewed.status, 200);
  const beforeDelete = await reviewed.json();
  const reviewerDelete = await send(
    "DELETE",
    `/members/records/${charlie.id}`,
    undefined,
    charlie.token,
  );
  assert.equal(reviewerDelete.status, 200);
  const afterDelete = await send("GET", postPath, undefined, token);
  assert.equal(afterDelete.status, 200);
  assert.deepEqual(await afterDelete.json(), {
    ...beforeDelete,
    reviewer: null,
  });

  const changePolicy = await patchSchema(
    "posts",
    {
      ...posts,
      fields: [...posts.fields, { ...reviewer, onDelete: "cascade" }],
    },
    "change-reviewer-policy",
    "add-reviewer",
  );
  assert.equal(changePolicy.status, 400);
  const retarget = await patchSchema(
    "posts",
    {
      ...posts,
      fields: [...posts.fields, { ...reviewer, target: "posts" }],
    },
    "retarget-reviewer",
    "add-reviewer",
  );
  assert.equal(retarget.status, 400);
  const removed = await patchSchema(
    "posts",
    posts,
    "remove-reviewer",
    "add-reviewer",
  );
  assert.equal(removed.status, 200);
  const postWithoutReviewer = await send("GET", postPath, undefined, token);
  assert.equal(
    Object.hasOwn(await postWithoutReviewer.json(), "reviewer"),
    false,
  );

  const snapshotPath = "?format=snapshot";
  const exported = await send("GET", snapshotPath, undefined, token);
  assert.equal(exported.status, 200);
  const snapshot = await exported.json();
  assert.equal(snapshot.version, 1);
  const exportedPosts = snapshot.collections.find(
    ({ name }) => name === "posts",
  );
  assert.deepEqual(exportedPosts, posts);
  const exportedMembers = snapshot.collections.find(
    ({ name }) => name === "members",
  );
  const restored = await send(
    "POST",
    snapshotPath,
    {
      id: "restore-relations",
      parentRevision: "remove-reviewer",
      snapshot: {
        version: snapshot.version,
        collections: [
          {
            ...exportedPosts,
            name: "copied_posts",
            fields: exportedPosts.fields.map((field) =>
              field.name === "author"
                ? { ...field, target: "copied_members", onDelete: "cascade" }
                : field,
            ),
            indexes: [
              {
                name: "idx_copied_posts_author",
                fields: ["author"],
                unique: false,
              },
            ],
          },
          { ...exportedMembers, name: "copied_members" },
        ],
      },
    },
    token,
  );
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).applied, true);
  const copied = await send("GET", "/copied_posts", undefined, token);
  assert.deepEqual(
    (await copied.json()).collection.fields.find(
      ({ name }) => name === "author",
    ),
    {
      name: "author",
      type: "relation",
      required: false,
      hidden: false,
      target: "copied_members",
      onDelete: "cascade",
    },
  );
  const exportedCopy = await send("GET", snapshotPath, undefined, token);
  assert.equal(
    (await exportedCopy.json()).collections
      .find(({ name }) => name === "copied_posts")
      .fields.find(({ name }) => name === "author").onDelete,
    "cascade",
  );
  const copiedRules = await patchSchema(
    "copied_members",
    exportedMembers,
    "copied-member-delete",
    "restore-relations",
    { delete: '@auth.collection = "copied_members" && @record.id = @auth.id' },
  );
  assert.equal(copiedRules.status, 200);
  const copiedMember = await send(
    "POST",
    "/copied_members/records",
    { ...credentials, role: "editor" },
    token,
  );
  assert.equal(copiedMember.status, 201);
  const copiedId = (await copiedMember.json()).id;
  const copiedPost = await send(
    "POST",
    "/copied_posts/records",
    { author: copiedId },
    token,
  );
  assert.equal(copiedPost.status, 201);
  const copiedPostPath = `/copied_posts/records/${(await copiedPost.json()).id}`;
  const copiedLogin = await send(
    "POST",
    "/copied_members/auth-with-password",
    credentials,
  );
  assert.equal(copiedLogin.status, 200);
  const copiedToken = (await copiedLogin.json()).token;
  const listAsCopiedEditor = await send(
    "GET",
    "/posts/records",
    undefined,
    copiedToken,
  );
  assert.equal(listAsCopiedEditor.status, 200);
  assert.ok((await listAsCopiedEditor.json()).totalItems > 0);
  const directDelete = await send(
    "DELETE",
    copiedPostPath,
    undefined,
    copiedToken,
  );
  assert.equal(directDelete.status, 401);
  await assertError(directDelete, "unauthorized");
  const copiedDelete = await send(
    "DELETE",
    `/copied_members/records/${copiedId}`,
    undefined,
    copiedToken,
  );
  assert.equal(copiedDelete.status, 200);
  assert.equal(
    (await send("GET", copiedPostPath, undefined, token)).status,
    404,
  );
});

test("a portable schema imports atomically and preserves destination-only definitions", async (t) => {
  const invalidToken = randomBytes(32).toString("base64url");
  const credentials = {
    email: "importer@example.test",
    password: randomBytes(24).toString("base64url"),
  };
  const path = "/api/collections";
  const snapshotPath = `${path}?format=snapshot`;

  async function withAdmin(check) {
    const persist = await mkdtemp(join(tmpdir(), "stackwick-snapshot-"));
    t.after(() => rm(persist, { recursive: true, force: true }));
    await applyLocalMigrations(persist);
    await seedAdmin(persist, { ...credentials, name: "Importer" });
    const worker = await startLocalWorker(persist);
    try {
      const origin = await worker.url;
      const send = (method, pathname, body, token) =>
        worker.fetch(new URL(pathname, origin), {
          method,
          headers: {
            ...(body ? { "Content-Type": "application/json" } : {}),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      const login = await send(
        "POST",
        `${path}/__admins/auth-with-password`,
        credentials,
      );
      assert.equal(login.status, 200);
      const { token } = await login.json();
      return await check(
        (method, pathname, body, bearer = token) =>
          send(method, pathname, body, bearer),
        persist,
      );
    } finally {
      await worker.dispose();
    }
  }

  const members = {
    name: "members",
    kind: "auth",
    fields: [
      ...authCatalogFields,
      { name: "display_name", type: "text", required: false, hidden: false },
    ],
    indexes: [
      {
        name: "idx_members_display_name",
        fields: ["display_name"],
        unique: false,
      },
    ],
  };
  const snapshot = await withAdmin(async (send) => {
    assert.equal(
      (
        await send("POST", path, {
          id: "notes-source",
          parentRevision: "root",
          name: "notes",
          kind: "base",
          fields: [{ name: "title", type: "text", required: true }],
        })
      ).status,
      201,
    );
    const authCreate = {
      id: "members-source",
      parentRevision: "notes-source",
      ...members,
    };
    assert.equal(
      (await send("POST", path, authCreate, invalidToken)).status,
      401,
    );
    for (const name of ["email", "password", "password_verifier"]) {
      assert.equal(
        (
          await send("POST", path, {
            ...authCreate,
            fields: [...members.fields, { name, type: "text" }],
          })
        ).status,
        400,
      );
    }
    const accountCollection = await send("POST", path, authCreate);
    assert.equal(accountCollection.status, 201);
    assert.deepEqual(await accountCollection.json(), {
      revision: authCreate.id,
      collection: members,
    });
    assert.deepEqual(await (await send("GET", `${path}/members`)).json(), {
      revision: authCreate.id,
      collection: { ...members, isSystem: false },
    });
    const response = await send("GET", snapshotPath);
    assert.equal(response.status, 200);
    return response.json();
  });
  assert.deepEqual(
    snapshot.collections.find(({ name }) => name === "members"),
    members,
  );

  const destination = await withAdmin(async (send, persist) => {
    const initial = { id: "import-notes", parentRevision: "root", snapshot };
    assert.equal(
      (await send("POST", snapshotPath, initial, invalidToken)).status,
      401,
    );
    assert.equal(
      (
        await send("POST", snapshotPath, {
          ...initial,
          snapshot: { ...snapshot, version: 2 },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await send("POST", snapshotPath, {
          ...initial,
          snapshot: {
            ...snapshot,
            collections: [...snapshot.collections, ...snapshot.collections],
          },
        })
      ).status,
      400,
    );
    const imported = await send("POST", snapshotPath, initial);
    assert.equal(imported.status, 200);
    assert.deepEqual(await imported.json(), {
      revision: initial.id,
      applied: true,
    });
    assert.deepEqual(await (await send("GET", snapshotPath)).json(), snapshot);
    assert.equal((await send("POST", snapshotPath, initial)).status, 409);

    const notes = snapshot.collections.find(({ name }) => name === "notes");
    const localField = {
      name: "local_note",
      type: "text",
      required: false,
      hidden: true,
    };
    const localIndex = {
      name: "idx_local_note",
      fields: ["local_note"],
      unique: false,
    };
    assert.equal(
      (
        await send("PATCH", `${path}/notes`, {
          id: "add-local",
          parentRevision: initial.id,
          fields: [...notes.fields, localField],
          indexes: [localIndex],
        })
      ).status,
      200,
    );

    const noteBody = {
      name: "body",
      type: "text",
      required: false,
      hidden: true,
    };
    const extendedNotes = {
      ...notes,
      fields: [...notes.fields, noteBody],
    };
    const tags = {
      name: "tags",
      kind: "base",
      fields: builtInCatalogFields,
      indexes: [],
    };
    const extendedMembers = {
      ...members,
      fields: [
        ...members.fields,
        { name: "bio", type: "text", required: false, hidden: true },
      ],
    };
    const update = {
      id: "import-more",
      parentRevision: "add-local",
      snapshot: {
        version: 1,
        collections: [extendedMembers, extendedNotes, tags],
      },
    };
    const before = await (await send("GET", snapshotPath)).json();
    assert.equal(
      (
        await send("POST", snapshotPath, {
          ...update,
          parentRevision: initial.id,
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await send("POST", snapshotPath, {
          ...update,
          snapshot: {
            version: 1,
            collections: [
              extendedMembers,
              extendedNotes,
              {
                ...tags,
                indexes: [{ ...localIndex, fields: ["id"] }],
              },
            ],
          },
        })
      ).status,
      409,
    );
    assert.deepEqual(await (await send("GET", snapshotPath)).json(), before);
    assert.equal((await send("GET", `${path}/tags`)).status, 404);

    const applied = await send("POST", snapshotPath, update);
    assert.equal(applied.status, 200);
    assert.deepEqual(await applied.json(), {
      revision: update.id,
      applied: true,
    });
    assert.deepEqual(await (await send("GET", snapshotPath)).json(), {
      version: 1,
      collections: [
        extendedMembers,
        {
          ...extendedNotes,
          fields: [...notes.fields, localField, noteBody],
          indexes: [localIndex],
        },
        tags,
      ],
    });
    const unchanged = await send("POST", snapshotPath, {
      ...update,
      id: "unchanged",
      parentRevision: update.id,
    });
    assert.equal(unchanged.status, 200);
    assert.deepEqual(await unchanged.json(), {
      revision: update.id,
      applied: false,
    });
    return persist;
  });

  const { stdout } = await run("wrangler", [
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    destination,
    "--json",
    "--command",
    `SELECT
      (SELECT "notnull" FROM pragma_table_info('members') WHERE name = 'email') AS email_required,
      (SELECT "notnull" FROM pragma_table_info('members') WHERE name = 'password_verifier') AS verifier_required,
      (SELECT count(*) FROM pragma_index_list('members') AS indexes
        WHERE indexes."unique" = 1 AND indexes.origin = 'u'
          AND (SELECT group_concat(name) FROM pragma_index_info(indexes.name)) = 'email') AS email_unique,
      (SELECT name FROM pragma_index_info('idx_members_display_name')) AS indexed_field,
      (SELECT count(*) FROM members) AS accounts`,
  ]);
  assert.deepEqual(JSON.parse(stdout)[0].results, [
    {
      email_required: 1,
      verifier_required: 1,
      email_unique: 1,
      indexed_field: "display_name",
      accounts: 0,
    },
  ]);
});

test("an admin updates and deletes every collection's records through one API", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-unified-records-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);

  const invalidToken = randomBytes(32).toString("base64url");
  const firstPassword = randomBytes(24).toString("base64url");
  const secondPassword = randomBytes(24).toString("base64url");
  const secondUpdatedPassword = randomBytes(24).toString("base64url");
  const memberPassword = randomBytes(24).toString("base64url");
  const updatedMemberPassword = randomBytes(24).toString("base64url");
  const otherMemberPassword = randomBytes(24).toString("base64url");
  await seedAdmin(persist, {
    name: "First Admin",
    email: "first@example.test",
    password: firstPassword,
  });
  const worker = await startLocalWorker(persist);
  try {
    const origin = await worker.url;
    let token;
    const send = (method, pathname, body, bearer) =>
      worker.fetch(new URL(pathname, origin), {
        method,
        headers: {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const login = (collection, email, password) =>
      send(
        "POST",
        `/api/collections/${collection}/auth-with-password`,
        { email, password },
        undefined,
      );

    const firstLogin = await login(
      "__admins",
      "first@example.test",
      firstPassword,
    );
    assert.equal(firstLogin.status, 200);
    ({ token } = await firstLogin.json());

    const membersCollection = await send(
      "POST",
      "/api/collections",
      {
        id: "create-members",
        parentRevision: "root",
        name: "members",
        kind: "auth",
        fields: [
          { name: "display_name", type: "text", required: true },
          { name: "private_note", type: "text", hidden: true },
        ],
      },
      token,
    );
    assert.equal(membersCollection.status, 201);

    const memberResponse = await send(
      "POST",
      "/api/collections/members/records",
      {
        email: "member@example.test",
        password: memberPassword,
        display_name: "Pending Member",
        private_note: "original",
      },
      token,
    );
    assert.equal(memberResponse.status, 201);
    const member = await memberResponse.json();
    const otherMemberResponse = await send(
      "POST",
      "/api/collections/members/records",
      {
        email: "other@example.test",
        password: otherMemberPassword,
        display_name: "Other Member",
      },
      token,
    );
    assert.equal(otherMemberResponse.status, 201);
    const otherMember = await otherMemberResponse.json();
    const memberPath = `/api/collections/members/records/${member.id}`;

    assert.equal(
      (
        await send(
          "PATCH",
          memberPath,
          { display_name: "No access" },
          invalidToken,
        )
      ).status,
      401,
    );
    for (const invalid of [
      {},
      { display_name: 7 },
      { email: "invalid" },
      { password: "short" },
      { password_verifier: "provided" },
      { id: "custom" },
    ]) {
      const response = await send("PATCH", memberPath, invalid, token);
      assert.equal(response.status, 400);
      await assertError(response, "invalid_record");
    }

    const updatedResponse = await send(
      "PATCH",
      memberPath,
      { display_name: "Updated Member", private_note: "changed" },
      token,
    );
    assert.equal(updatedResponse.status, 200);
    const updatedMember = await updatedResponse.json();
    assert.deepEqual(updatedMember, {
      id: member.id,
      created_at: member.created_at,
      updated_at: updatedMember.updated_at,
      display_name: "Updated Member",
    });
    assert.ok(updatedMember.updated_at >= member.updated_at);

    const credentialResponse = await send(
      "PATCH",
      memberPath,
      {
        email: "  Updated@Example.test ",
        password: updatedMemberPassword,
      },
      token,
    );
    assert.equal(credentialResponse.status, 200);
    const credentialsUpdated = await credentialResponse.json();
    assert.equal(credentialsUpdated.id, member.id);
    assert.equal(credentialsUpdated.display_name, "Updated Member");
    assert.equal(Object.hasOwn(credentialsUpdated, "email"), false);
    assert.equal(Object.hasOwn(credentialsUpdated, "private_note"), false);

    assert.equal(
      (await login("members", "member@example.test", memberPassword)).status,
      401,
    );
    assert.equal(
      (await login("members", "member@example.test", updatedMemberPassword))
        .status,
      401,
    );
    const memberLogin = await login(
      "members",
      "updated@example.test",
      updatedMemberPassword,
    );
    assert.equal(memberLogin.status, 200);
    const memberToken = (await memberLogin.json()).token;
    const me = await send(
      "GET",
      "/api/collections/members/auth/me",
      undefined,
      memberToken,
    );
    assert.equal(me.status, 200);
    assert.deepEqual(await me.json(), credentialsUpdated);

    const conflict = await send(
      "PATCH",
      memberPath,
      { email: "other@example.test" },
      token,
    );
    assert.equal(conflict.status, 409);
    await assertError(conflict, "update_conflict");

    const missingMember = await send(
      "PATCH",
      "/api/collections/members/records/missing",
      { display_name: "Missing" },
      token,
    );
    assert.equal(missingMember.status, 404);
    await assertError(missingMember, "record_not_found");
    const missingCollection = await send(
      "PATCH",
      "/api/collections/missing/records/anything",
      { name: "Missing" },
      token,
    );
    assert.equal(missingCollection.status, 404);
    await assertError(missingCollection, "collection_not_found");

    const secondAdminResponse = await send(
      "POST",
      "/api/collections/__admins/records",
      {
        name: "Second Admin",
        email: "second@example.test",
        password: secondPassword,
      },
      token,
    );
    assert.equal(secondAdminResponse.status, 201);
    const secondAdmin = await secondAdminResponse.json();
    const secondAdminPath = `/api/collections/__admins/records/${secondAdmin.id}`;
    for (const invalid of [{ name: null }, { email: "invalid" }]) {
      assert.equal(
        (await send("PATCH", secondAdminPath, invalid, token)).status,
        400,
      );
    }
    const adminUpdate = await send(
      "PATCH",
      secondAdminPath,
      {
        name: "Second Renamed",
        email: "  SECOND@example.test ",
        password: secondUpdatedPassword,
      },
      token,
    );
    assert.equal(adminUpdate.status, 200);
    const renamedAdmin = await adminUpdate.json();
    assert.deepEqual(renamedAdmin, {
      id: secondAdmin.id,
      created_at: secondAdmin.created_at,
      updated_at: renamedAdmin.updated_at,
      name: "Second Renamed",
    });
    assert.equal(
      (await login("__admins", "second@example.test", secondPassword)).status,
      401,
    );
    const secondLogin = await login(
      "__admins",
      "second@example.test",
      secondUpdatedPassword,
    );
    assert.equal(secondLogin.status, 200);
    const secondToken = (await secondLogin.json()).token;

    const deletedMember = await send(
      "DELETE",
      `/api/collections/members/records/${otherMember.id}`,
      undefined,
      token,
    );
    assert.equal(deletedMember.status, 200);
    assert.deepEqual(await deletedMember.envelope(), {
      data: null,
      error: null,
    });
    const repeatedDelete = await send(
      "DELETE",
      `/api/collections/members/records/${otherMember.id}`,
      undefined,
      token,
    );
    assert.equal(repeatedDelete.status, 404);
    await assertError(repeatedDelete, "record_not_found");
    assert.equal(
      (
        await send(
          "DELETE",
          `/api/collections/members/records/${otherMember.id}`,
          undefined,
          invalidToken,
        )
      ).status,
      401,
    );
    assert.equal(
      (await login("members", "other@example.test", otherMemberPassword))
        .status,
      401,
    );

    const deletedAdmin = await send(
      "DELETE",
      secondAdminPath,
      undefined,
      token,
    );
    assert.equal(deletedAdmin.status, 200);
    assert.equal(
      (
        await send(
          "GET",
          "/api/collections/__admins/auth/me",
          undefined,
          secondToken,
        )
      ).status,
      401,
    );
    assert.equal(
      (await send("GET", "/api/collections/__admins/auth/me", undefined, token))
        .status,
      200,
    );
    const missingAdmin = await send(
      "DELETE",
      "/api/collections/__admins/records/missing",
      undefined,
      token,
    );
    assert.equal(missingAdmin.status, 404);
    await assertError(missingAdmin, "record_not_found");
  } finally {
    await worker.dispose();
  }

  const { stdout } = await run("wrangler", [
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    persist,
    "--json",
    "--command",
    `SELECT email, password_verifier, private_note,
       (SELECT count(*) FROM members) AS members,
       (SELECT count(*) FROM __admins) AS admins
     FROM members`,
  ]);
  const [stored] = JSON.parse(stdout)[0].results;
  assert.equal(stored.email, "updated@example.test");
  assert.equal(stored.private_note, "changed");
  assert.equal(stored.members, 1);
  assert.equal(stored.admins, 1);
  assert.ok(
    await verifyPassword(
      updatedMemberPassword,
      stored.password_verifier,
      testPasswordPepper,
    ),
  );
});

test("readiness requires an explicitly bootstrapped D1 database", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-d1-"));
  t.after(() => rm(persist, { recursive: true, force: true }));

  async function checkReadiness(status, ready) {
    const worker = await startLocalWorker(persist);
    try {
      const response = await worker.fetch(new URL("/ready", await worker.url));
      assert.equal(response.status, status);
      if (ready) assert.deepEqual(await response.json(), { ready: true });
      else await assertError(response, "not_ready");
    } finally {
      await worker.dispose();
    }
  }

  await checkReadiness(503, false);
  await applyLocalMigrations(persist);
  await checkReadiness(200, true);
});

test("admins manage sessions through the system collection", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-sessions-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  await applyLocalMigrations(persist);
  const admin = {
    email: "sessions@example.test",
    password: randomBytes(18).toString("base64url"),
  };
  await seedAdmin(persist, { ...admin, name: "Session Admin" });
  const worker = await startLocalWorker(persist);
  t.after(() => worker.dispose());
  const origin = await worker.url;
  const send = (method, path, body, token) =>
    worker.fetch(new URL(`/api/collections${path}`, origin), {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const login = await send("POST", "/__admins/auth-with-password", admin);
  assert.equal(login.status, 200);
  const { token } = await login.json();
  const definition = await send("GET", "/__sessions", undefined, token);
  assert.equal(definition.status, 200);
  const collection = (await definition.json()).collection;
  assert.equal(collection.isSystem, true);
  assert.equal(collection.kind, "base");
  for (const operation of ["list", "view", "create", "update", "delete"]) {
    assert.equal(collection.rules[operation], "@auth.is_admin = true");
  }
  assert.equal(
    collection.fields.find(({ name }) => name === "token_verifier").hidden,
    true,
  );
  for (const name of ["created_at", "expires_at", "revoked_at"]) {
    assert.equal(
      collection.fields.find((field) => field.name === name).type,
      "timestamp",
    );
  }
  const members = await send(
    "POST",
    "",
    {
      id: "create-members",
      parentRevision: "root",
      name: "members",
      kind: "auth",
    },
    token,
  );
  assert.equal(members.status, 201);
  const account = {
    email: "member@example.test",
    password: randomBytes(18).toString("base64url"),
  };
  const created = await send("POST", "/members/records", account, token);
  assert.equal(created.status, 201);
  const member = await created.json();
  const memberLogin = await send(
    "POST",
    "/members/auth-with-password",
    account,
  );
  assert.equal(memberLogin.status, 200);
  const memberSession = await memberLogin.json();
  const memberToken = memberSession.token;
  assert.equal(isCanonicalTimestamp(memberSession.expiresAt), true);

  const listed = await send("GET", "/__sessions/records", undefined, token);
  assert.equal(listed.status, 200);
  const page = await listed.json();
  const session = page.items.find(
    (item) =>
      item.collection_name === "members" && item.record_id === member.id,
  );
  assert.ok(session);
  assert.equal(Object.hasOwn(session, "token_verifier"), false);
  assert.equal(isCanonicalTimestamp(session.created_at), true);
  assert.equal(session.expires_at, memberSession.expiresAt);
  assert.equal(
    (await send("GET", "/__sessions/records", undefined, memberToken)).status,
    401,
  );
  assert.equal(
    (await send("GET", "/members/auth/sessions", undefined, token)).status,
    404,
  );

  const createdExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const createdSessionResponse = await send(
    "POST",
    "/__sessions/records",
    {
      collection_name: "members",
      record_id: member.id,
      expires_at: createdExpiresAt,
    },
    token,
  );
  assert.equal(createdSessionResponse.status, 201);
  const createdSession = await createdSessionResponse.json();
  assert.equal(createdSession.collection_name, "members");
  assert.equal(createdSession.record_id, member.id);
  assert.equal(createdSession.created_at.length > 0, true);
  assert.equal(isCanonicalTimestamp(createdSession.created_at), true);
  assert.equal(createdSession.expires_at, createdExpiresAt);
  assert.equal(Object.hasOwn(createdSession, "token_verifier"), false);
  assert.equal(Object.hasOwn(createdSession, "token"), false);
  const invalidSession = await send(
    "POST",
    "/__sessions/records",
    {
      collection_name: "members",
      record_id: member.id,
      expires_at: Math.floor(Date.now() / 1000),
    },
    token,
  );
  assert.equal(invalidSession.status, 400);
  const invalidSessionError = await assertError(
    invalidSession,
    "invalid_record",
  );
  assert.equal(invalidSessionError.details[0].field, "expires_at");
  assert.equal(invalidSessionError.details[0].code, "invalid_type");

  const moved = await send(
    "PATCH",
    `/__sessions/records/${session.id}`,
    { collection_name: "__admins" },
    token,
  );
  assert.equal(moved.status, 400);
  assert.equal(
    (await assertError(moved, "invalid_record")).details[0].code,
    "field_not_writable",
  );
  const forged = await send(
    "POST",
    "/__sessions/records",
    {
      collection_name: "members",
      record_id: member.id,
      token_verifier: "forged",
    },
    token,
  );
  assert.equal(forged.status, 400);
  const revokedAt = new Date().toISOString();
  const revoked = await send(
    "PATCH",
    `/__sessions/records/${session.id}`,
    { revoked_at: revokedAt },
    token,
  );
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json()).revoked_at, revokedAt);
  assert.equal(
    (await send("GET", "/members/auth/me", undefined, memberToken)).status,
    401,
  );
  assert.equal(
    (await send("GET", `/members/records/${member.id}`, undefined, token))
      .status,
    200,
  );
  const removed = await send(
    "DELETE",
    `/__sessions/records/${session.id}`,
    undefined,
    token,
  );
  assert.equal(removed.status, 200);
  assert.equal(
    (await send("GET", `/__sessions/records/${session.id}`, undefined, token))
      .status,
    404,
  );
});
