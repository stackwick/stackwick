/**
 * Hosted Stackwick smoke test. Run with Bun from the repository root.
 * Supply STACKWICK_URL and, for admin checks, STACKWICK_ADMIN_EMAIL and
 * STACKWICK_ADMIN_PASSWORD through the environment. Never put them here.
 */
import { parseArgs } from "node:util";
import { exportRecordCsv } from "./dashboard/record-csv.ts";
import {
  type CreateCollectionInput,
  type Credentials,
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

async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    const result = await run();
    console.log(`PASS ${name} (${Math.round(performance.now() - started)} ms)`);
    return result;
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

function scopedFetch(
  origin: string,
  samples: Map<string, number[]>,
): FetchLike {
  return async (url, init) => {
    const target = new URL(url);
    check(
      target.origin === origin,
      "Request attempted to leave the configured origin.",
    );
    const route = target.pathname
      .replace(
        /^(\/api\/collections\/)(?!__(?:admins|sessions)(?:\/|$))[^/]+/,
        "$1:collection",
      )
      .replace(/(\/records\/)[^/]+$/, "$1:id");
    const operation = `${init.method ?? "GET"} ${route}${target.searchParams.get("format") === "snapshot" ? " (snapshot)" : ""}`;
    const timeout = AbortSignal.timeout(20_000);
    const started = performance.now();
    let outcome = "no response";
    try {
      const response = await fetch(url, {
        ...init,
        redirect: init.redirect ?? "error",
        signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      });
      outcome = String(response.status);
      return response;
    } finally {
      const key = `${operation} → ${outcome}`;
      const bucket = samples.get(key) ?? [];
      bucket.push(performance.now() - started);
      samples.set(key, bucket);
    }
  };
}

function printLatencies(samples: Map<string, number[]>) {
  if (!samples.size) return;
  console.log(
    "\nHTTP latency in ms, from fetch to response headers (includes network; excludes body parsing and Worker CPU accounting)",
  );
  console.table(
    [...samples]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([request, times]) => {
        const sorted = times.toSorted((a, b) => a - b);
        const percentile = (fraction: number) =>
          sorted[Math.ceil(fraction * sorted.length) - 1].toFixed(1);
        return {
          request,
          count: sorted.length,
          min: sorted[0].toFixed(1),
          p50: percentile(0.5),
          p95: percentile(0.95),
          max: percentile(1),
          mean: (
            sorted.reduce((sum, elapsed) => sum + elapsed, 0) / sorted.length
          ).toFixed(1),
        };
      }),
  );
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
  await step("Dashboard redirect and unknown-route envelope", async () => {
    const redirect = await request(new URL("/_", origin).href, {
      redirect: "manual",
    });
    check(
      redirect.status === 308 && redirect.headers.get("location") === "/_/",
      "Dashboard redirect is incorrect.",
    );
    await redirect.body?.cancel();
    const missing = await request(
      new URL("/api/smoke_missing_route", origin).href,
      {},
    );
    const payload = (await missing.json()) as {
      data?: unknown;
      error?: { code?: string };
    };
    check(
      missing.status === 404 &&
        payload.data === null &&
        payload.error?.code === "not_found",
      "The missing route did not return the expected API envelope.",
    );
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

function listAccountSessions(admin: StackwickClient, id: string) {
  return admin.listRecords("__sessions", {
    filter: { field: "record_id", value: id },
    perPage: 100,
  });
}

async function cleanAccountSessions(
  admin: StackwickClient,
  collection: string,
  id: string,
) {
  const { items } = await listAccountSessions(admin, id);
  for (const session of items) {
    if (session.collection_name === collection)
      await admin.deleteRecord("__sessions", session.id);
  }
}

async function exerciseSessions(
  admin: StackwickClient,
  primary: StackwickClient,
  connection: { baseUrl: string; fetch: FetchLike },
  account: { collection: string; id: string; login: Credentials },
) {
  const before = await listAccountSessions(admin, account.id);
  const known = new Set(before.items.map(({ id }) => id));
  let storedToken: string | null = null;
  const tokenStorage = {
    getToken: () => storedToken,
    setToken: (token: string | null) => {
      storedToken = token;
    },
  };
  const login = createStackwickClient({ ...connection, tokenStorage });
  const issued = await login.authWithPassword(
    account.collection,
    account.login,
  );
  const restarted = createStackwickClient({ ...connection, tokenStorage });
  check(
    (await restarted.me(account.collection)).id === account.id,
    "An SDK client could not restore the stored session.",
  );
  await expectApiError(
    () => primary.listRecords("__sessions"),
    401,
    "unauthorized",
  );

  const sessions = await listAccountSessions(admin, account.id);
  const session = sessions.items.find(({ id }) => !known.has(id));
  check(
    session &&
      session.collection_name === account.collection &&
      !Object.hasOwn(session, "token_verifier"),
    "The new session was missing or exposed its verifier.",
  );
  const manual = await admin.createRecord("__sessions", {
    collection_name: account.collection,
    record_id: account.id,
    expires_at: issued.expiresAt,
  });
  check(
    manual.record_id === account.id &&
      !Object.hasOwn(manual, "token") &&
      !Object.hasOwn(manual, "token_verifier"),
    "A managed session exposed credentials or referenced the wrong account.",
  );
  await expectApiError(
    () =>
      admin.updateRecord("__sessions", session.id, {
        collection_name: account.collection,
      }),
    400,
    "invalid_record",
  );
  await admin.updateRecord("__sessions", session.id, {
    revoked_at: new Date().toISOString(),
  });
  await expectApiError(
    () => restarted.me(account.collection),
    401,
    "unauthorized",
  );
  await admin.updateRecord("__sessions", session.id, {
    revoked_at: null,
    expires_at: "2000-01-01T00:00:00.000Z",
  });
  await expectApiError(
    () => restarted.me(account.collection),
    401,
    "unauthorized",
  );
  await admin.updateRecord("__sessions", session.id, {
    expires_at: issued.expiresAt,
  });
  check(
    (await restarted.me(account.collection)).id === account.id,
    "The restored session remained invalid.",
  );
  await admin.deleteRecord("__sessions", session.id);
  await admin.deleteRecord("__sessions", manual.id);
  await expectApiError(
    () => restarted.me(account.collection),
    401,
    "unauthorized",
  );
  check(
    (await primary.me(account.collection)).id === account.id,
    "Revocation affected a different session.",
  );
}

async function clearFixtureRecords(admin: StackwickClient, collection: string) {
  for (;;) {
    const { items } = await admin.listRecords(collection, { perPage: 100 });
    if (!items.length) return;
    for (const record of items) await admin.deleteRecord(collection, record.id);
  }
}

async function exerciseSupportDesk(
  admin: StackwickClient,
  createClient: () => StackwickClient,
) {
  const prefix = `support_${crypto.randomUUID().slice(0, 8)}`;
  const accounts = `${prefix}_accounts`;
  const tickets = `${prefix}_tickets`;
  const replies = `${prefix}_replies`;
  const signedIn = `@auth.collection = "${accounts}"`;
  const agentAccess = `${signedIn} && @auth.role = "agent"`;
  const ticketAccess = `${signedIn} && (@record.customer = @auth.id || @auth.role = "agent")`;
  const replyAccess = `${signedIn} && (@record.ticket.customer = @auth.id || @auth.role = "agent")`;
  const createdCollections: string[] = [];
  const accountIds: string[] = [];

  try {
    await step(
      "Support desk: create collections, relations, and rules",
      async () => {
        let { revision } = await admin.listCollections();
        const definitions: Omit<
          CreateCollectionInput,
          "id" | "parentRevision"
        >[] = [
          {
            name: accounts,
            kind: "auth",
            fields: [
              {
                name: "role",
                type: "text",
                required: true,
                checks: { oneOf: ["customer", "agent"] },
              },
            ],
          },
          {
            name: tickets,
            kind: "base",
            fields: [
              {
                name: "customer",
                type: "relation",
                required: true,
                target: accounts,
              },
              { name: "subject", type: "text", required: true },
              {
                name: "status",
                type: "text",
                required: true,
                default: "open",
                checks: { oneOf: ["open", "resolved"] },
              },
            ],
            indexes: [{ name: `${prefix}_tickets_status`, fields: ["status"] }],
          },
          {
            name: replies,
            kind: "base",
            fields: [
              {
                name: "ticket",
                type: "relation",
                required: true,
                target: tickets,
                onDelete: "cascade",
              },
              {
                name: "author",
                type: "relation",
                required: true,
                target: accounts,
              },
              { name: "body", type: "text", required: true },
            ],
          },
        ];
        for (const definition of definitions) {
          const applied = await admin.createCollection({
            ...definition,
            id: `create_${definition.name}`,
            parentRevision: revision,
          });
          createdCollections.push(definition.name);
          revision = applied.revision;
        }
        const ticketSchema = await admin.getCollection(tickets);
        await admin.updateCollection(tickets, {
          id: `${prefix}_ticket_rules`,
          parentRevision: ticketSchema.revision,
          fields: ticketSchema.collection.fields,
          indexes: ticketSchema.collection.indexes,
          rules: {
            list: ticketAccess,
            view: ticketAccess,
            create: `${signedIn} && @new.customer = @auth.id && @new.status = "open"`,
            update: `${agentAccess} && !@new.customer:changed`,
          },
        });
        const replySchema = await admin.getCollection(replies);
        await admin.updateCollection(replies, {
          id: `${prefix}_reply_rules`,
          parentRevision: replySchema.revision,
          fields: replySchema.collection.fields,
          indexes: replySchema.collection.indexes,
          rules: {
            list: replyAccess,
            view: replyAccess,
            create: `${signedIn} && @new.author = @auth.id && (@new.ticket.customer = @auth.id || @auth.role = "agent")`,
          },
        });
      },
    );

    async function provision(name: string, role: "agent" | "customer") {
      const login = {
        email: `${name}.${prefix}@example.test`,
        password: crypto.randomUUID(),
      };
      const { id } = await admin.createRecord(accounts, { ...login, role });
      accountIds.push(id);
      const client = createClient();
      await client.authWithPassword(accounts, login);
      return { id, client };
    }

    const { customer, other, agent, firstTicket, reply } = await step(
      "Support desk: provision accounts, tickets, and replies",
      async () => {
        const customer = await provision("mira", "customer");
        const other = await provision("sam", "customer");
        const agent = await provision("alex", "agent");
        const firstTicket = await customer.client.createRecord(tickets, {
          customer: customer.id,
          subject: "Invoice was charged twice",
        });
        await customer.client.createRecord(tickets, {
          customer: customer.id,
          subject: "Update billing address",
        });
        await other.client.createRecord(tickets, {
          customer: other.id,
          subject: "Cannot download receipt",
        });
        const reply = await agent.client.createRecord(replies, {
          ticket: firstTicket.id,
          author: agent.id,
          body: "We found the duplicate charge.",
        });
        return { customer, other, agent, firstTicket, reply };
      },
    );

    await step(
      "Support desk: verify permissions and resolve a ticket after a schema update",
      async () => {
        await expectApiError(
          () => other.client.getRecord(tickets, firstTicket.id),
          404,
          "record_not_found",
        );
        await expectApiError(
          () => other.client.getRecord(replies, reply.id),
          404,
          "record_not_found",
        );
        await expectApiError(
          () =>
            other.client.createRecord(replies, {
              ticket: firstTicket.id,
              author: other.id,
              body: "Unrelated reply",
            }),
          401,
          "unauthorized",
        );
        await expectApiError(
          () =>
            customer.client.updateRecord(tickets, firstTicket.id, {
              status: "resolved",
            }),
          404,
          "record_not_found",
        );
        check(
          (await customer.client.getRecord(replies, reply.id)).body ===
            "We found the duplicate charge.",
          "The customer could not read the agent's reply.",
        );

        const { collection, revision } = await admin.getCollection(tickets);
        await admin.updateCollection(tickets, {
          id: `${prefix}_add_resolution`,
          parentRevision: revision,
          fields: [...collection.fields, { name: "resolution", type: "text" }],
          indexes: collection.indexes,
        });
        const existing = await customer.client.getRecord(
          tickets,
          firstTicket.id,
        );
        check(
          existing.status === "open" && existing.resolution === null,
          "The schema update changed the existing ticket or backfilled its resolution.",
        );
        await agent.client.updateRecord(tickets, firstTicket.id, {
          status: "resolved",
          resolution: "Duplicate payment refunded.",
        });
        const resolved = await customer.client.getRecord(
          tickets,
          firstTicket.id,
        );
        check(
          resolved.status === "resolved" &&
            resolved.resolution === "Duplicate payment refunded." &&
            resolved.subject === firstTicket.subject &&
            resolved.customer === customer.id,
          "The customer could not see the resolution or the ticket lost existing data.",
        );
      },
    );

    await step("Support desk: verify the ticket report", async () => {
      const first = await agent.client.listRecords(tickets, { perPage: 2 });
      const second = await agent.client.listRecords(tickets, {
        page: 2,
        perPage: 2,
      });
      const allTickets = [...first.items, ...second.items];
      const open = allTickets.filter(({ status }) => status === "open").length;
      const resolved = allTickets.filter(
        ({ status }) => status === "resolved",
      ).length;
      const openQueue = await agent.client.listRecords(tickets, {
        filter: { field: "status", value: "open" },
      });
      const customerQueue = await customer.client.listRecords(tickets);
      check(
        first.totalItems === 3 &&
          first.totalPages === 2 &&
          new Set(allTickets.map(({ id }) => id)).size === 3 &&
          open === 2 &&
          resolved === 1 &&
          openQueue.totalItems === open &&
          customerQueue.totalItems === 2 &&
          customerQueue.items.every(
            (ticket) => ticket.customer === customer.id,
          ),
        "The paginated report, open queue, or customer-scoped count is incorrect.",
      );
      console.table([
        { project: "Support desk", tickets: allTickets.length, open, resolved },
      ]);
    });
  } finally {
    for (const id of accountIds) {
      await cleanup("Remove support desk account sessions", () =>
        cleanAccountSessions(admin, accounts, id),
      );
    }
    for (const name of createdCollections.toReversed()) {
      await cleanup(`Remove support desk records from ${name}`, () =>
        clearFixtureRecords(admin, name),
      );
    }
    if (createdCollections.length)
      console.log(
        `Support desk schemas remain: ${createdCollections.join(", ")}`,
      );
  }
}

async function fixtures(
  admin: StackwickClient,
  anonymous: StackwickClient,
  createClient: (token?: string) => StackwickClient,
  request: FetchLike,
  origin: string,
  matchingPosts: number,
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
  let extraAdminId = "";
  const extraAdmin = createClient();
  const defaultPriority = "normal";
  const pageSize = 25;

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
            {
              name: "priority",
              type: "text",
              required: true,
              default: defaultPriority,
              checks: { oneOf: [defaultPriority, "urgent"] },
            },
            { name: "done", type: "boolean", required: true, default: false },
            {
              name: "effort",
              type: "real",
              required: true,
              default: 0.5,
              checks: { min: 0, max: 8 },
            },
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
              indexes: [
                ...collection.indexes,
                { name: `${prefix}_${name}_index`, fields: [name] },
              ],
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
            ) &&
            !current.collection.indexes.some(
              ({ name }) => name === `${prefix}_${additions[1 - winner]}_index`,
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
              create: `${allowedWriter} && @request.body.title:isset && @new.author = @auth.id && starts_with(@new.title, "Smoke ") && length(@new.title) <= 120`,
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
          `${owner} && exists(${users}, ${users}.id = @auth.id && ${users}.${role} = "writer") && @request.method = "GET" && @record.created_at <= @now && @record.category in ["export", "other"] && (@request.query["marker"] is null || @request.query["marker"] = "ok")`,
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
      "An existing admin can provision another admin and rotate its credentials",
      async () => {
        const login = {
          email: `admin.${suffix}@example.test`,
          password: crypto.randomUUID(),
        };
        const created = await admin.createRecord("__admins", {
          ...login,
          name: "Temporary smoke admin",
        });
        extraAdminId = created.id;
        await extraAdmin.authWithPassword("__admins", login);
        check(
          (await extraAdmin.me("__admins")).id === extraAdminId,
          "The added admin could not authenticate.",
        );
        const password = crypto.randomUUID();
        await expectApiError(
          () =>
            admin.updateRecord("__admins", extraAdminId, { password: "short" }),
          400,
          "invalid_record",
        );
        await admin.updateRecord("__admins", extraAdminId, { password });
        await expectApiError(
          () => createClient().authWithPassword("__admins", login),
          401,
          "invalid_credentials",
        );
        await revokeSession(extraAdmin, "__admins", createClient);
        await extraAdmin.authWithPassword("__admins", { ...login, password });
        await revokeSession(extraAdmin, "__admins", createClient);
      },
    );

    await step(
      "Session storage, admin session CRUD, expiry, and revocation",
      () =>
        exerciseSessions(
          admin,
          alice,
          { baseUrl: origin, fetch: request },
          {
            collection: users,
            id: aliceId,
            login: aliceLogin,
          },
        ),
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
          () =>
            alice.createRecord(posts, { ...input, priority: "unsupported" }),
          400,
          "invalid_record",
        );
        await expectApiError(
          () => alice.createRecord(posts, { ...input, effort: 9 }),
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
            ...(rank % 3 === 0 && { done: true }),
            ...(rank % 4 === 0 && { priority: "urgent" }),
            ...(rank % 2 === 0 && { effort: 1.5 }),
          });
          if (rank === 1) {
            alicePost = record.id;
            check(
              record.priority === defaultPriority &&
                record.done === false &&
                record.effort === 0.5 &&
                typeof record.created_at === "string" &&
                record.updated_at === record.created_at,
              "Defaults or generated timestamps were not returned.",
            );
          }
          check(
            !Object.hasOwn(record, "internal_note"),
            "A hidden field appeared in a record response.",
          );
        }
        bobPost = (
          await bob.createRecord(posts, {
            ...input,
            author: bobId,
            rank: matchingPosts + 1,
          })
        ).id;
        await alice.createRecord(posts, {
          ...input,
          category: "other",
          rank: matchingPosts + 2,
        });
      },
    );

    await step(
      "List rules, exact filtering, stable pagination, and duplicate query rejection",
      async () => {
        const filter = { field: "category", value: "export" };
        const sort = { field: "rank", direction: "desc" as const };
        const page = await alice.listRecords(posts, { filter, sort });
        const lastPage = Math.ceil(matchingPosts / pageSize);
        const last = await alice.listRecords(posts, {
          filter,
          sort,
          page: lastPage,
        });
        const beyond = await alice.listRecords(posts, {
          filter,
          sort,
          page: lastPage + 1,
        });
        check(
          page.totalItems === matchingPosts &&
            page.totalPages === lastPage &&
            page.items.length === pageSize &&
            page.items[0].rank === matchingPosts &&
            last.totalItems === matchingPosts &&
            last.items.length === matchingPosts - (lastPage - 1) * pageSize &&
            last.items.at(-1)?.rank === 1 &&
            beyond.totalItems === matchingPosts &&
            beyond.items.length === 0,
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
      "Typed filters and CSV aggregates agree across every page",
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
          AbortSignal.timeout(120_000),
        );
        const [header, ...rows] = (await csv.text()).trimEnd().split("\r\n");
        const columns = header.split(",");
        const rank = columns.indexOf("rank");
        const done = columns.indexOf("done");
        const priority = columns.indexOf("priority");
        const effort = columns.indexOf("effort");
        check(
          rank >= 0 &&
            done >= 0 &&
            priority >= 0 &&
            effort >= 0 &&
            !columns.includes("internal_note") &&
            rows.length === matchingPosts &&
            rows.every(
              (row, index) =>
                Number(row.split(",")[rank]) === matchingPosts - index,
            ),
          "The CSV columns, row count, or row order were incorrect.",
        );
        const projected = rows.map((row) => row.split(","));
        const totalRank = projected.reduce(
          (sum, row) => sum + Number(row[rank]),
          0,
        );
        const totalEffort = projected.reduce(
          (sum, row) => sum + Number(row[effort]),
          0,
        );
        const completed = projected.filter(
          (row) => row[done] === "true",
        ).length;
        const urgent = projected.filter(
          (row) => row[priority] === "urgent",
        ).length;
        const donePage = await alice.listRecords(posts, {
          filter: { field: "done", value: true },
        });
        check(
          totalRank === (matchingPosts * (matchingPosts + 1)) / 2 &&
            totalEffort ===
              matchingPosts * 0.5 + Math.floor(matchingPosts / 2) &&
            completed === Math.floor(matchingPosts / 3) &&
            donePage.totalItems === completed &&
            urgent === Math.floor(matchingPosts / 4),
          "Exported totals differ from the seeded values or the typed List filter.",
        );
        console.table([
          {
            rows: rows.length,
            completed,
            urgent,
            totalRank,
            totalEffort,
            meanEffort: (totalEffort / rows.length).toFixed(2),
          },
        ]);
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
      "Field visibility and field/index removal take effect without losing records",
      async () => {
        const before = await admin.getCollection(posts);
        const probe = before.collection.fields.find(
          ({ name }) => name === "left_probe" || name === "right_probe",
        );
        check(probe, "The winning schema field is missing.");
        const saved = await admin.updateCollection(posts, {
          id: `${prefix}_field_visibility`,
          parentRevision: before.revision,
          fields: before.collection.fields
            .filter(({ name }) => name !== probe.name)
            .map((field) =>
              field.name === "internal_note"
                ? { ...field, hidden: false }
                : field,
            ),
          indexes: before.collection.indexes.filter(
            ({ name }) => name !== `${prefix}_${probe.name}_index`,
          ),
        });
        check(
          !saved.collection.fields.some(({ name }) => name === probe.name) &&
            !saved.collection.indexes.some(
              ({ name }) => name === `${prefix}_${probe.name}_index`,
            ) &&
            (await admin.getRecord(posts, alicePost)).internal_note ===
              "Fixture secret column",
          "Schema removal or field visibility did not take effect.",
        );
        const restored = await admin.updateCollection(posts, {
          id: `${prefix}_restore_visibility`,
          parentRevision: saved.revision,
          fields: saved.collection.fields.map((field) =>
            field.name === "internal_note" ? { ...field, hidden: true } : field,
          ),
          indexes: saved.collection.indexes,
        });
        check(
          restored.collection.fields.some(
            ({ name, hidden }) => name === "internal_note" && hidden,
          ) &&
            !Object.hasOwn(
              await admin.getRecord(posts, alicePost),
              "internal_note",
            ),
          "The hidden field was still projected after restoring visibility.",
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
    if (extraAdmin.getToken())
      await cleanup("Revoke temporary admin session", () =>
        revokeSession(extraAdmin, "__admins", createClient),
      );
    if (extraAdminId) {
      await cleanup("Remove temporary admin and its sessions", async () => {
        await cleanAccountSessions(admin, "__admins", extraAdminId);
        await admin.deleteRecord("__admins", extraAdminId);
        await expectApiError(
          () => admin.getRecord("__admins", extraAdminId),
          404,
          "record_not_found",
        );
      });
    }
    for (const id of [aliceId, bobId].filter(Boolean)) {
      await cleanup("Remove fixture session records", () =>
        cleanAccountSessions(admin, users, id),
      );
    }
    // Remove only rows in collections created successfully by this run. Delete
    // dependent records before their auth accounts. There is no drop API.
    for (const collection of fixtureCollections.toReversed()) {
      await cleanup(`Remove fixture records from ${collection}`, () =>
        clearFixtureRecords(admin, collection),
      );
    }
    if (fixtureCollections.length)
      console.log(`Fixture schemas remain: ${fixtureCollections.join(", ")}`);
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      fixtures: { type: "boolean" },
      rows: { type: "string" },
    },
  });
  if (values.help) {
    console.log(`Usage: bun run test.ts [--fixtures [--rows=80]]
  STACKWICK_URL                 Worker origin (required)
  STACKWICK_ADMIN_EMAIL         Optional admin sign-in
  STACKWICK_ADMIN_PASSWORD      Optional admin sign-in

Without --fixtures, runs health, readiness, dashboard asset, and access
checks. Admin sign-in, if configured, also checks the catalog and snapshot
export and then revokes the test session. With --fixtures, use a disposable
deployment: isolated collections are created, and their rows are cleaned up.
Stackwick has no drop-collection API, so the empty schemas remain.
The write suite also builds a support desk from scratch, with customer
accounts, agent replies, ticket resolution, and a paginated report.

--rows changes the number of matching records in the fixture export (30–500).
The runner reports per-route/status latency, including p50 and p95, and checks
data aggregates against the deterministic fixture data.

Still verify manually: the actual Deploy to Cloudflare button, secret prompt
and fresh first-admin setup; browser sign-in, record editing, rule autocomplete,
and clicking Export CSV on the deployed dashboard. The script checks CSV
contents through the same dashboard exporter but does not drive a browser.`);
    return;
  }
  const origin = targetOrigin(process.env.STACKWICK_URL);
  const email = process.env.STACKWICK_ADMIN_EMAIL;
  const password = process.env.STACKWICK_ADMIN_PASSWORD;
  const withFixtures = values.fixtures === true;
  const rows = values.rows ?? "80";
  check(
    values.rows === undefined || withFixtures,
    "--rows requires --fixtures.",
  );
  check(
    /^\d+$/.test(rows) && Number(rows) >= 30 && Number(rows) <= 500,
    "--rows must be an integer from 30 to 500.",
  );
  check(
    Boolean(email) === Boolean(password),
    "Set both admin environment variables, or neither.",
  );
  check(
    !withFixtures || (email && password),
    "--fixtures requires both admin environment variables.",
  );

  const samples = new Map<string, number[]>();
  const request = scopedFetch(origin, samples);
  const createClient = (token?: string) =>
    createStackwickClient({ baseUrl: origin, fetch: request, token });
  const anonymous = createClient();
  const admin = createClient();
  try {
    await checkPublicRoutes(origin, request, anonymous);
    if (!email || !password) {
      console.log("SKIP authenticated checks (no admin credentials supplied).");
      return;
    }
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

    if (withFixtures) {
      await exerciseSupportDesk(admin, createClient);
      await fixtures(
        admin,
        anonymous,
        createClient,
        request,
        origin,
        Number(rows),
      );
    } else {
      console.log(
        "SKIP schema and record writes (use --fixtures on a disposable deployment).",
      );
    }
  } finally {
    if (admin.getToken())
      await cleanup("Admin logout revokes the test session", () =>
        revokeSession(admin, "__admins", createClient),
      );
    printLatencies(samples);
  }
}

await main().catch((error: unknown) => {
  console.error(`FAIL ${describe(error)}`);
  process.exitCode = 1;
});
