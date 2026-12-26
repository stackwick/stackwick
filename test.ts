/**
 * Hosted Stackwick smoke test. Run with Bun from the repository root.
 * Supply STACKWICK_URL and, for admin checks, STACKWICK_ADMIN_EMAIL and
 * STACKWICK_ADMIN_PASSWORD through the environment. Never put them here.
 */
import { exportRecordCsv } from "./dashboard/record-csv.ts";
import {
  createStackwickClient,
  type FetchLike,
  StackwickApiError,
  type StackwickClient,
  StackwickResponseError,
} from "./packages/client/src/index.ts";

class SmokeFailure extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new SmokeFailure(message);
}

function describe(error: unknown): string {
  if (error instanceof SmokeFailure) return error.message;
  if (error instanceof StackwickApiError)
    return `Unexpected API response (HTTP ${error.status}).`;
  if (error instanceof StackwickResponseError)
    return `Malformed API response (HTTP ${error.status}, ${error.reason}).`;
  if (error instanceof Error && error.name === "TimeoutError")
    return "Request timed out.";
  return "Unexpected request failure.";
}

async function step(name: string, run: () => Promise<void>) {
  try {
    await run();
    console.log(`PASS ${name}`);
  } catch (error) {
    throw new SmokeFailure(`${name}: ${describe(error)}`);
  }
}

async function cleanup(name: string, run: () => Promise<void>) {
  try {
    await step(name, run);
  } catch (error) {
    console.error(`FAIL ${describe(error)}`);
    process.exitCode = 1;
  }
}

async function expectApiError(
  action: () => Promise<unknown>,
  status: number,
  code: string,
) {
  try {
    await action();
  } catch (error) {
    check(
      error instanceof StackwickApiError &&
        error.status === status &&
        error.code === code,
      `Expected HTTP ${status} (${code}). ${describe(error)}`,
    );
    return;
  }
  throw new SmokeFailure(
    `Expected HTTP ${status} (${code}), but the request succeeded.`,
  );
}

function targetOrigin(value: string | undefined) {
  check(value, "Set STACKWICK_URL to the Worker origin.");
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  check(
    (url.protocol === "https:" || (url.protocol === "http:" && local)) &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash,
    "Use an HTTPS origin, or HTTP on localhost, without a path or credentials.",
  );
  return url.origin;
}

function scopedFetch(origin: string): FetchLike {
  return (url, init) => {
    check(
      new URL(url).origin === origin,
      "Request attempted to leave the configured origin.",
    );
    const timeout = AbortSignal.timeout(20_000);
    return fetch(url, {
      ...init,
      redirect: "error",
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
  };
}

async function checkPublicRoutes(
  origin: string,
  request: FetchLike,
  anonymous: StackwickClient,
) {
  await step("Worker health and D1 readiness", async () => {
    check(
      (await anonymous.health()).status === "ok",
      "Health did not return ok.",
    );
    check((await anonymous.ready()).ready === true, "D1 is not ready.");
  });
  await step("Dashboard HTML, asset routes, and security headers", async () => {
    const asset = (path: string) => request(new URL(path, origin).href, {});
    const [html, js, css] = await Promise.all([
      asset("/_/"),
      asset("/_/dashboard.js"),
      asset("/_/dashboard.css"),
    ]);
    check(
      html.status === 200 &&
        html.headers.get("content-type")?.includes("text/html"),
      "Dashboard HTML is missing.",
    );
    check(
      html.headers
        .get("content-security-policy")
        ?.includes("script-src 'self'"),
      "Dashboard CSP is missing its same-origin script policy.",
    );
    const markup = await html.text();
    check(
      markup.includes("/_/dashboard.js") && markup.includes("/_/dashboard.css"),
      "Dashboard HTML does not load its bundled assets.",
    );
    for (const [response, mime] of [
      [js, "javascript"],
      [css, "text/css"],
    ] as const) {
      check(
        response.status === 200 &&
          response.headers.get("content-type")?.includes(mime) &&
          response.headers.get("x-content-type-options") === "nosniff" &&
          (await response.text()).length > 0,
        "A dashboard asset is missing or served with incorrect headers.",
      );
    }
  });
  await step(
    "Anonymous admin routes are locked and invalid pagination is rejected",
    async () => {
      await expectApiError(
        () => anonymous.listCollections(),
        401,
        "unauthorized",
      );
      await expectApiError(() => anonymous.me("__admins"), 401, "unauthorized");
      await expectApiError(
        () => anonymous.listRecords("__admins"),
        401,
        "unauthorized",
      );
      await expectApiError(
        () => anonymous.listRecords("__admins", { perPage: 101 }),
        400,
        "invalid_pagination",
      );
    },
  );
}

async function revokeSession(
  client: StackwickClient,
  collection: string,
  createClient: (token?: string) => StackwickClient,
) {
  const token = client.getToken();
  check(token, "No session token was issued.");
  await client.signOut(collection);
  check(!client.getToken(), "The client kept the token after logout.");
  await expectApiError(
    () => createClient(token).me(collection),
    401,
    "unauthorized",
  );
}

async function fixtures(
  admin: StackwickClient,
  anonymous: StackwickClient,
  createClient: (token?: string) => StackwickClient,
  request: FetchLike,
  origin: string,
) {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const prefix = `smoke_${suffix}`;
  const users = `${prefix}_users`;
  const posts = `${prefix}_posts`;
  const copy = `${prefix}_copy`;
  const role = `${prefix}_role`;
  const fixtureCollections: string[] = [];
  const alice = createClient();
  const bob = createClient();
  // These credentials are generated for this run and never printed.
  const aliceLogin = {
    email: `alice.${suffix}@example.test`,
    password: crypto.randomUUID(),
  };
  const bobLogin = {
    email: `bob.${suffix}@example.test`,
    password: crypto.randomUUID(),
  };
  const owner = `@auth.collection = "${users}" && @auth.${role} = "writer" && @record.author.id = @auth.id`;
  const allowedWriter = `@auth.collection = "${users}" && @auth.${role} = "writer"`;
  let aliceId = "";
  let bobId = "";
  let alicePost = "";
  let bobPost = "";
  const matchingPosts = 30;

  try {
    await step(
      "Create isolated auth and base schemas with a relation",
      async () => {
        const parent = await admin.listCollections();
        const auth = await admin.createCollection({
          id: `${prefix}_create_users`,
          parentRevision: parent.revision,
          name: users,
          kind: "auth",
          fields: [
            { name: role, type: "text" },
            { name: "display_name", type: "text" },
          ],
        });
        fixtureCollections.push(users);
        await admin.createCollection({
          id: `${prefix}_create_posts`,
          parentRevision: auth.revision,
          name: posts,
          kind: "base",
          fields: [
            { name: "title", type: "text", required: true },
            { name: "content", type: "text" },
            { name: "rank", type: "integer", required: true },
            { name: "category", type: "text", required: true },
            { name: "internal_note", type: "text", hidden: true },
            { name: "author", type: "relation", target: users, required: true },
          ],
          indexes: [{ name: `${prefix}_rank`, fields: ["rank"] }],
        });
        fixtureCollections.push(posts);
      },
    );

    await step(
      "Concurrent schema saves allow one winner and leave no losing field",
      async () => {
        const { collection, revision } = await admin.getCollection(posts);
        const additions = ["left_probe", "right_probe"];
        const revisions = await Promise.allSettled(
          additions.map((name) =>
            admin.updateCollection(posts, {
              id: `${prefix}_${name}`,
              parentRevision: revision,
              fields: [...collection.fields, { name, type: "text" }],
              indexes: collection.indexes,
            }),
          ),
        );
        const winner = revisions.findIndex(
          (result) => result.status === "fulfilled",
        );
        check(
          winner >= 0 &&
            revisions.filter((result) => result.status === "fulfilled")
              .length === 1,
          "Expected exactly one concurrent schema change to succeed.",
        );
        const other = revisions[1 - winner];
        check(
          other.status === "rejected" &&
            other.reason instanceof StackwickApiError &&
            other.reason.status === 409 &&
            other.reason.code === "schema_conflict",
          "The losing schema save did not return schema_conflict.",
        );
        const current = await admin.getCollection(posts);
        check(
          current.revision === `${prefix}_${additions[winner]}` &&
            current.collection.fields.some(
              ({ name }) => name === additions[winner],
            ) &&
            !current.collection.fields.some(
              ({ name }) => name === additions[1 - winner],
            ),
          "The catalog does not reflect exactly the winning schema save.",
        );
      },
    );

    await step(
      "Rules compile for ownership, live roles, relations, and submitted fields",
      async () => {
        const auth = await admin.getCollection(users);
        await admin.updateCollection(users, {
          fields: auth.collection.fields,
          indexes: auth.collection.indexes,
          id: `${prefix}_account_rules`,
          parentRevision: auth.revision,
          rules: {
            update: `@auth.collection = "${users}" && @record.id = @auth.id && !@new.${role}:changed`,
          },
        });
        const notes = await admin.getCollection(posts);
        const save = (id: string, list: string) =>
          admin.updateCollection(posts, {
            fields: notes.collection.fields,
            indexes: notes.collection.indexes,
            id: `${prefix}_${id}`,
            parentRevision: notes.revision,
            rules: {
              list,
              view: owner,
              create: `${allowedWriter} && @new.author = @auth.id && starts_with(@new.title, "Smoke ") && length(@new.title) <= 120`,
              update: `${owner} && !@new.author:changed && !@request.body.content:isset`,
              delete: owner,
            },
          });
        await expectApiError(
          () => save("bad_rule", "@new.title is null"),
          400,
          "invalid_rule",
        );
        await save(
          "post_rules",
          `${owner} && @request.method = "GET" && @record.created_at <= @now && @record.category in ["export", "other"] && (@request.query["marker"] is null || @request.query["marker"] = "ok")`,
        );
      },
    );

    await step(
      "Ordinary account login, identity, protected profile fields, and admin separation",
      async () => {
        const aliceRecord = await admin.createRecord(users, {
          ...aliceLogin,
          [role]: "writer",
          display_name: "Alice",
        });
        const bobRecord = await admin.createRecord(users, {
          ...bobLogin,
          [role]: "writer",
          display_name: "Bob",
        });
        aliceId = aliceRecord.id;
        bobId = bobRecord.id;
        await expectApiError(
          () => admin.createRecord(users, aliceLogin),
          409,
          "create_conflict",
        );
        await expectApiError(
          () =>
            alice.authWithPassword(users, {
              ...aliceLogin,
              password: crypto.randomUUID(),
            }),
          401,
          "invalid_credentials",
        );
        await alice.authWithPassword(users, aliceLogin);
        await bob.authWithPassword(users, bobLogin);
        const account = await alice.me(users);
        check(
          account.id === aliceId &&
            !("email" in account) &&
            !("password_verifier" in account),
          "The ordinary identity was incorrect or included private fields.",
        );
        await expectApiError(
          () => alice.listCollections(),
          401,
          "unauthorized",
        );
        await expectApiError(
          () => alice.getRecord(users, aliceId),
          401,
          "unauthorized",
        );
        await expectApiError(
          () => alice.updateRecord(users, aliceId, { [role]: "owner" }),
          404,
          "record_not_found",
        );
        check(
          (
            await alice.updateRecord(users, aliceId, {
              display_name: "Alice Fixture",
            })
          ).display_name === "Alice Fixture",
          "An allowed profile update did not persist.",
        );
      },
    );

    await step(
      "Record creation validates input, ownership, relations, and projection",
      async () => {
        const input = {
          title: "Smoke fixture",
          content: "Original",
          rank: 1,
          category: "export",
          internal_note: "Fixture secret column",
          author: aliceId,
        };
        await expectApiError(
          () => alice.createRecord(posts, { ...input, rank: "one" }),
          400,
          "invalid_record",
        );
        await expectApiError(
          () => alice.createRecord(posts, { ...input, author: bobId }),
          401,
          "unauthorized",
        );
        await expectApiError(
          () => alice.createRecord(posts, { ...input, title: "Wrong prefix" }),
          401,
          "unauthorized",
        );
        await expectApiError(
          () =>
            admin.createRecord(posts, {
              ...input,
              author: crypto.randomUUID(),
            }),
          400,
          "invalid_record",
        );
        for (let rank = 1; rank <= matchingPosts; rank++) {
          const record = await alice.createRecord(posts, {
            ...input,
            rank,
            title: `Smoke note ${rank}`,
          });
          if (rank === 1) alicePost = record.id;
          check(
            !Object.hasOwn(record, "internal_note"),
            "A hidden field appeared in a record response.",
          );
        }
        bobPost = (
          await bob.createRecord(posts, { ...input, author: bobId, rank: 31 })
        ).id;
        await alice.createRecord(posts, {
          ...input,
          category: "other",
          rank: 32,
        });
      },
    );

    await step(
      "List rules, exact filtering, stable pagination, and duplicate query rejection",
      async () => {
        const filter = { field: "category", value: "export" };
        const sort = { field: "rank", direction: "desc" as const };
        const page = await alice.listRecords(posts, { filter, sort });
        const next = await alice.listRecords(posts, { filter, sort, page: 2 });
        check(
          page.totalItems === matchingPosts &&
            page.totalPages === 2 &&
            page.items.length === 25 &&
            page.items[0].rank === 30 &&
            next.totalItems === matchingPosts &&
            next.items.length === 5 &&
            next.items.at(-1)?.rank === 1,
          "Filtering, sort order, or page totals disagreed.",
        );
        check(
          (await anonymous.listRecords(posts, { filter })).totalItems === 0,
          "An anonymous caller received records.",
        );
        check(
          (
            await alice.listRecords(posts, {
              filter: { field: "id", value: bobPost },
            })
          ).totalItems === 0,
          "An exact filter exposed another account's record.",
        );
        await expectApiError(
          () => admin.listRecords(posts, { sort: { field: "internal_note" } }),
          400,
          "invalid_list_query",
        );
        const duplicate = await request(
          new URL(
            `/api/collections/${posts}/records?marker=ok&marker=ok`,
            origin,
          ).href,
          {
            headers: { Authorization: `Bearer ${alice.getToken()}` },
          },
        );
        const error = (await duplicate.json()) as { error?: { code?: string } };
        check(
          duplicate.status === 400 &&
            error.error?.code === "invalid_rule_query",
          "A repeated rule query parameter was not rejected.",
        );
      },
    );

    await step(
      "View, update, role changes, and foreign-key deletion respect rules",
      async () => {
        check(
          (await alice.getRecord(posts, alicePost)).content === "Original",
          "The owner could not view the record.",
        );
        await expectApiError(
          () => bob.getRecord(posts, alicePost),
          404,
          "record_not_found",
        );
        await expectApiError(
          () => bob.updateRecord(posts, alicePost, { title: "Smoke blocked" }),
          404,
          "record_not_found",
        );
        await expectApiError(
          () => alice.updateRecord(posts, alicePost, { content: null }),
          404,
          "record_not_found",
        );
        await expectApiError(
          () => alice.updateRecord(posts, alicePost, { author: bobId }),
          404,
          "record_not_found",
        );
        const updated = await alice.updateRecord(posts, alicePost, {
          title: "Smoke updated",
          author: aliceId,
        });
        check(
          updated.title === "Smoke updated" && updated.content === "Original",
          "An allowed update failed or changed protected content.",
        );
        await admin.updateRecord(users, aliceId, { [role]: "reader" });
        check(
          (await alice.listRecords(posts)).totalItems === 0,
          "Revoking the role did not take effect on the current session.",
        );
        await admin.updateRecord(users, aliceId, { [role]: "writer" });
        check(
          (await alice.listRecords(posts)).totalItems === matchingPosts + 1,
          "Restoring the role did not restore access.",
        );
        await expectApiError(
          () => admin.deleteRecord(users, bobId),
          409,
          "relation_conflict",
        );
        await expectApiError(
          () => bob.deleteRecord(posts, alicePost),
          404,
          "record_not_found",
        );
      },
    );

    await step(
      "Filtered CSV includes every page in order and excludes hidden columns",
      async () => {
        const csv = await exportRecordCsv(
          {
            getCollection: admin.getCollection,
            listRecords: alice.listRecords,
          },
          posts,
          {
            filter: { field: "category", value: "export" },
            sort: { field: "rank", direction: "desc" },
          },
          AbortSignal.timeout(60_000),
        );
        const [header, ...rows] = (await csv.text()).trimEnd().split("\r\n");
        const columns = header.split(",");
        const rank = columns.indexOf("rank");
        check(
          rank >= 0 &&
            !columns.includes("internal_note") &&
            rows.length === matchingPosts &&
            rows.every(
              (row, index) =>
                Number(row.split(",")[rank]) === matchingPosts - index,
            ),
          "The CSV columns, row count, or row order were incorrect.",
        );
      },
    );

    await step(
      "Failed unique-index apply rolls back its field and schema revision",
      async () => {
        const before = await admin.getCollection(posts);
        const indexName = `${prefix}_category_unique`;
        await expectApiError(
          () =>
            admin.updateCollection(posts, {
              id: `${prefix}_failed_apply`,
              parentRevision: before.revision,
              fields: [
                ...before.collection.fields,
                { name: "failed_ddl_probe", type: "text" },
              ],
              indexes: [
                ...before.collection.indexes,
                { name: indexName, fields: ["category"], unique: true },
              ],
            }),
          409,
          "schema_conflict",
        );
        const after = await admin.getCollection(posts);
        check(
          after.revision === before.revision &&
            !after.collection.fields.some(
              ({ name }) => name === "failed_ddl_probe",
            ) &&
            !after.collection.indexes.some(({ name }) => name === indexName),
          "A failed schema change left catalog state behind.",
        );
        await expectApiError(
          () =>
            admin.updateRecord(posts, alicePost, { failed_ddl_probe: "test" }),
          400,
          "invalid_record",
        );
      },
    );

    await step(
      "Snapshot import copies an isolated schema without copying its data",
      async () => {
        const before = await admin.getCollection(posts);
        const exported = await admin.exportSchemaSnapshot();
        const definition = exported.collections.find(
          ({ name }) => name === posts,
        );
        check(definition, "The fixture was missing from the schema snapshot.");
        const input = {
          id: `${prefix}_import`,
          parentRevision: before.revision,
          snapshot: {
            version: 1 as const,
            collections: [{ ...definition, name: copy, indexes: [] }],
          },
        };
        check(
          (await admin.importSchemaSnapshot(input)).applied,
          "The fixture snapshot was not imported.",
        );
        fixtureCollections.push(copy);
        const copied = await admin.getCollection(copy);
        check(
          copied.collection.fields.some(
            ({ name, target }) => name === "author" && target === users,
          ) &&
            (await admin.listRecords(copy)).totalItems === 0 &&
            (await admin.listRecords(posts)).totalItems === matchingPosts + 2,
          "The snapshot did not recreate the relation, imported data, or changed source rows.",
        );
        await expectApiError(
          () => admin.importSchemaSnapshot(input),
          409,
          "schema_conflict",
        );
      },
    );

    await step(
      "An owner can delete their record and logout revokes the session",
      async () => {
        await bob.deleteRecord(posts, bobPost);
        await expectApiError(
          () => admin.getRecord(posts, bobPost),
          404,
          "record_not_found",
        );
        await revokeSession(bob, users, createClient);
        await revokeSession(alice, users, createClient);
      },
    );
  } finally {
    for (const client of [alice, bob]) {
      if (client.getToken()) {
        await cleanup("Revoke a fixture session", () =>
          revokeSession(client, users, createClient),
        );
      }
    }
    // Remove only rows in collections created successfully by this run. Delete
    // dependent records before their auth accounts. There is no drop API.
    for (const collection of fixtureCollections.toReversed()) {
      await cleanup(`Remove fixture records from ${collection}`, async () => {
        for (;;) {
          const { items } = await admin.listRecords(collection, {
            perPage: 100,
          });
          if (!items.length) break;
          for (const record of items)
            await admin.deleteRecord(collection, record.id);
        }
      });
    }
    if (fixtureCollections.length)
      console.log(`Fixture schemas remain: ${fixtureCollections.join(", ")}`);
  }
}

async function main() {
  const flags = process.argv.slice(2);
  if (flags.includes("--help")) {
    console.log(`Usage: bun run test.ts [--fixtures]
  STACKWICK_URL                 Worker origin (required)
  STACKWICK_ADMIN_EMAIL         Optional admin sign-in
  STACKWICK_ADMIN_PASSWORD      Optional admin sign-in

Without --fixtures, runs health, readiness, dashboard asset, and access
checks. Admin sign-in, if configured, also checks the catalog and snapshot
export and then revokes the test session. With --fixtures, use a disposable
deployment: isolated collections are created, and their rows are cleaned up.
Stackwick has no drop-collection API, so the empty schemas remain.

Still verify manually: the actual Deploy to Cloudflare button, secret prompt
and fresh first-admin setup; browser sign-in, record editing, rule autocomplete,
and clicking Export CSV on the deployed dashboard. The script checks CSV
contents through the same dashboard exporter but does not drive a browser.`);
    return;
  }
  check(
    flags.length === 0 || (flags.length === 1 && flags[0] === "--fixtures"),
    "Use --help for supported options.",
  );
  const origin = targetOrigin(process.env.STACKWICK_URL);
  const email = process.env.STACKWICK_ADMIN_EMAIL;
  const password = process.env.STACKWICK_ADMIN_PASSWORD;
  const withFixtures = flags.includes("--fixtures");
  check(
    Boolean(email) === Boolean(password),
    "Set both admin environment variables, or neither.",
  );
  check(
    !withFixtures || (email && password),
    "--fixtures requires both admin environment variables.",
  );

  const request = scopedFetch(origin);
  const createClient = (token?: string) =>
    createStackwickClient({ baseUrl: origin, fetch: request, token });
  const anonymous = createClient();
  await checkPublicRoutes(origin, request, anonymous);
  if (!email || !password) {
    console.log("SKIP authenticated checks (no admin credentials supplied).");
    return;
  }

  const admin = createClient();
  try {
    await step(
      "Hosted admin login, identity, catalog, and schema export",
      async () => {
        const session = await admin.authWithPassword("__admins", {
          email,
          password,
        });
        check(
          Date.parse(session.expiresAt) > Date.now(),
          "Admin session is already expired.",
        );
        const identity = await admin.me("__admins");
        check(
          typeof identity.id === "string" &&
            identity.id.length > 0 &&
            !("email" in identity) &&
            !("password_verifier" in identity),
          "Admin identity was missing or contained private fields.",
        );
        const { collections, revision } = await admin.listCollections();
        check(
          revision.length > 0 &&
            collections.some(
              ({ name, isSystem, kind }) =>
                name === "__admins" && isSystem && kind === "auth",
            ),
          "The admin system collection is missing.",
        );
        const snapshot = await admin.exportSchemaSnapshot();
        check(
          snapshot.version === 1 &&
            Array.isArray(snapshot.collections) &&
            snapshot.collections.every(({ name }) => !name.startsWith("__")),
          "The schema snapshot is invalid or includes system collections.",
        );
      },
    );

    if (withFixtures)
      await fixtures(admin, anonymous, createClient, request, origin);
    else
      console.log(
        "SKIP schema and record writes (use --fixtures on a disposable deployment).",
      );
  } finally {
    if (admin.getToken())
      await cleanup("Admin logout revokes the test session", () =>
        revokeSession(admin, "__admins", createClient),
      );
  }
}

await main().catch((error: unknown) => {
  console.error(`FAIL ${describe(error)}`);
  process.exitCode = 1;
});
