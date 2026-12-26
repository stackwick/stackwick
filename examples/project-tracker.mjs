import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { unstable_startWorker } from "wrangler";

const root = fileURLToPath(new URL("../", import.meta.url));
const run = promisify(execFile);
const credentials = (name) => ({
  email: `${name}@example.test`,
  password: randomUUID(),
});

async function createTrackerSchema(admin) {
  let { revision } = await admin.listCollections();
  const definitions = [
    {
      name: "people",
      kind: "auth",
      fields: [{ name: "display_name", type: "text", required: true }],
    },
    {
      name: "projects",
      kind: "base",
      fields: [
        { name: "name", type: "text", required: true },
        { name: "slug", type: "text", required: true },
      ],
      indexes: [{ name: "projects_slug", fields: ["slug"], unique: true }],
    },
    {
      name: "project_members",
      kind: "base",
      fields: [
        {
          name: "project",
          type: "relation",
          target: "projects",
          required: true,
          onDelete: "cascade",
        },
        {
          name: "member",
          type: "relation",
          target: "people",
          required: true,
          onDelete: "cascade",
        },
        {
          name: "role",
          type: "text",
          required: true,
          checks: { oneOf: ["editor", "viewer"] },
        },
      ],
      indexes: [
        {
          name: "project_member_pair",
          fields: ["project", "member"],
          unique: true,
        },
      ],
    },
    {
      name: "tasks",
      kind: "base",
      fields: [
        {
          name: "project",
          type: "relation",
          target: "projects",
          required: true,
          onDelete: "cascade",
        },
        {
          name: "assignee",
          type: "relation",
          target: "people",
          onDelete: "setNull",
        },
        {
          name: "title",
          type: "text",
          required: true,
          checks: { minLength: 1, maxLength: 120 },
        },
        {
          name: "status",
          type: "text",
          required: true,
          default: "todo",
          checks: { oneOf: ["todo", "in_progress", "done"] },
        },
        {
          name: "effort",
          type: "integer",
          required: true,
          checks: { min: 1, max: 20 },
        },
        { name: "internal_note", type: "text", hidden: true },
      ],
      indexes: [
        { name: "tasks_project_status", fields: ["project", "status"] },
      ],
    },
    {
      name: "task_updates",
      kind: "base",
      fields: [
        {
          name: "task",
          type: "relation",
          target: "tasks",
          required: true,
          onDelete: "cascade",
        },
        {
          name: "body",
          type: "text",
          required: true,
          checks: { minLength: 1 },
        },
      ],
    },
  ];
  for (const definition of definitions) {
    const created = await admin.createCollection({
      ...definition,
      id: `create-${definition.name}`,
      parentRevision: revision,
    });
    revision = created.revision;
  }

  const membership = (project, edit = false) =>
    `@auth.collection = "people" && exists(project_members, project_members.project = ${project} && project_members.member = @auth.id${edit ? ' && project_members.role = "editor"' : ""})`;

  const installRules = async (name, rules) => {
    const { revision: parentRevision, collection } =
      await admin.getCollection(name);
    await admin.updateCollection(name, {
      id: `rules-${name}`,
      parentRevision,
      fields: collection.fields,
      indexes: collection.indexes,
      rules,
    });
  };
  await installRules("projects", {
    list: membership("@record.id"),
    view: membership("@record.id"),
  });
  await installRules("tasks", {
    list: membership("@record.project"),
    view: membership("@record.project"),
    create: membership("@new.project", true),
    update: `${membership("@record.project", true)} && !@new.project:changed`,
    delete: membership("@record.project", true),
  });
  await installRules("task_updates", {
    list: membership("@record.task.project"),
    view: membership("@record.task.project"),
    create: membership("@new.task.project", true),
  });
}

async function getAll(client, collection, options) {
  const results = [];
  let page = 1;
  for (;;) {
    const data = await client.listRecords(collection, {
      ...options,
      page,
      perPage: 10,
    });
    results.push(...data.items);
    if (page >= data.totalPages) return results;
    page++;
  }
}

async function runTracker(makeClient, StackwickApiError) {
  const admin = makeClient();
  const ownerLogin = credentials("operator");
  const owner = await admin.createRecord("__admins", {
    ...ownerLogin,
    name: "Demo operator",
  });
  await admin.authWithPassword("__admins", ownerLogin);
  const denied = (status, code) => (error) =>
    error instanceof StackwickApiError &&
    error.status === status &&
    error.code === code;
  await assert.rejects(
    () =>
      makeClient().createRecord("__admins", {
        ...credentials("other"),
        name: "Another operator",
      }),
    denied(401, "unauthorized"),
  );
  await assert.rejects(
    () => admin.deleteRecord("__admins", owner.id),
    denied(409, "last_admin"),
  );
  assert.equal(
    (await admin.listCollections()).collections.filter(
      ({ isSystem }) => !isSystem,
    ).length,
    0,
  );
  await createTrackerSchema(admin);

  async function provision(name) {
    const login = credentials(name);
    const account = await admin.createRecord("people", {
      ...login,
      display_name: name,
    });
    const client = makeClient();
    await client.authWithPassword("people", login);
    assert.equal((await client.me("people")).id, account.id);
    return { ...account, client };
  }
  const mira = await provision("Mira");
  const jon = await provision("Jon");
  const sam = await provision("Sam");
  const billing = await admin.createRecord("projects", {
    name: "Billing refresh",
    slug: "billing",
  });
  const reports = await admin.createRecord("projects", {
    name: "Reporting launch",
    slug: "reports",
  });
  for (const [member, project, role] of [
    [mira, billing, "editor"],
    [jon, billing, "viewer"],
    [sam, reports, "editor"],
  ]) {
    await admin.createRecord("project_members", {
      member: member.id,
      project: project.id,
      role,
    });
  }

  const billingTasks = [];
  for (let index = 0; index < 30; index++) {
    billingTasks.push(
      await mira.client.createRecord("tasks", {
        project: billing.id,
        title: `Billing milestone ${String(index + 1).padStart(2, "0")}`,
        assignee: index % 2 === 0 ? mira.id : jon.id,
        status: ["todo", "in_progress", "done"][index % 3],
        effort: 1 + (index % 5),
        internal_note: "Operator-only estimate notes",
      }),
    );
  }
  for (let index = 0; index < 6; index++) {
    const task = await sam.client.createRecord("tasks", {
      project: reports.id,
      title: `Reporting milestone ${index + 1}`,
      assignee: sam.id,
      effort: 2,
    });
    assert.equal(task.status, "todo");
  }

  assert.deepEqual(
    (await mira.client.listRecords("projects")).items.map(({ id }) => id),
    [billing.id],
  );
  assert.deepEqual(
    (await sam.client.listRecords("projects")).items.map(({ id }) => id),
    [reports.id],
  );
  assert.equal((await makeClient().listRecords("tasks")).totalItems, 0);
  await assert.rejects(
    () => mira.client.listRecords("project_members"),
    denied(401, "unauthorized"),
  );
  await assert.rejects(
    () => sam.client.getRecord("tasks", billingTasks[0].id),
    denied(404, "record_not_found"),
  );
  await assert.rejects(
    () =>
      jon.client.createRecord("tasks", {
        project: billing.id,
        title: "Viewer write",
        effort: 1,
      }),
    denied(401, "unauthorized"),
  );
  await assert.rejects(
    () =>
      jon.client.updateRecord("tasks", billingTasks[0].id, { status: "done" }),
    denied(404, "record_not_found"),
  );
  await assert.rejects(
    () =>
      mira.client.updateRecord("tasks", billingTasks[0].id, {
        project: reports.id,
      }),
    denied(404, "record_not_found"),
  );

  const report = [];
  for (const [project, member, expected] of [
    [billing, jon, { tasks: 30, done: 10, effort: 90 }],
    [reports, sam, { tasks: 6, done: 0, effort: 12 }],
  ]) {
    const tasks = await getAll(member.client, "tasks", {
      filter: { field: "project", value: project.id },
      sort: { field: "title", direction: "asc" },
    });
    assert.ok(
      tasks.every(
        (task) =>
          task.project === project.id && !Object.hasOwn(task, "internal_note"),
      ),
    );
    const counts = { tasks: tasks.length, done: 0, effort: 0 };
    for (const task of tasks) {
      counts.done += Number(task.status === "done");
      counts.effort += task.effort;
    }
    assert.deepEqual(counts, expected);
    report.push({
      project: project.name,
      ...counts,
      open: counts.tasks - counts.done,
      completion: `${Math.round((100 * counts.done) / counts.tasks)}%`,
    });
  }
  console.table(report);

  const first = billingTasks[0].id;
  assert.equal(
    (await mira.client.updateRecord("tasks", first, { status: "done" })).status,
    "done",
  );
  const activity = await mira.client.createRecord("task_updates", {
    task: first,
    body: "Payment flow verified.",
  });
  assert.equal(
    (await jon.client.getRecord("task_updates", activity.id)).body,
    "Payment flow verified.",
  );
  await mira.client.deleteRecord("tasks", first);
  await assert.rejects(
    () => admin.getRecord("task_updates", activity.id),
    denied(404, "record_not_found"),
  );
  await jon.client.signOut("people");
  await admin.deleteRecord("people", jon.id);
  assert.equal(
    (await mira.client.getRecord("tasks", billingTasks[1].id)).assignee,
    null,
  );
  assert.equal(
    (
      await admin.listRecords("project_members", {
        filter: { field: "member", value: jon.id },
      })
    ).totalItems,
    0,
  );
  assert.equal((await admin.exportSchemaSnapshot()).collections.length, 5);
  await mira.client.signOut("people");
  await sam.client.signOut("people");
  await admin.signOut("__admins");
  console.log(
    "Project tracker verified: memberships, permissions, paginated reporting, and relation cleanup.",
  );
}

const persist = await mkdtemp(join(tmpdir(), "stackwick-project-tracker-"));
let worker;
try {
  await run("bun", ["run", "build:client"], { cwd: root });
  await run("bun", ["run", "build:dashboard"], { cwd: root });
  await run(
    join(root, "node_modules/.bin/wrangler"),
    ["d1", "migrations", "apply", "DB", "--local", "--persist-to", persist],
    { cwd: root },
  );

  worker = await unstable_startWorker({
    config: join(root, "wrangler.jsonc"),
    bindings: { PASSWORD_PEPPER: { type: "secret_text", value: randomUUID() } },
    dev: { persist, server: { port: 0 }, inspector: { port: 0 } },
  });
  const origin = (await worker.url).origin;
  const { createStackwickClient, StackwickApiError } = await import(
    "../packages/client/dist/index.js"
  );
  const makeClient = () =>
    createStackwickClient({
      baseUrl: origin,
      fetch: (url, init) =>
        worker.fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }),
    });
  assert.deepEqual(await makeClient().ready(), { ready: true });
  await runTracker(makeClient, StackwickApiError);
} finally {
  try {
    await worker?.dispose();
  } finally {
    await rm(persist, { recursive: true, force: true });
    console.log(
      "Removed the disposable Worker database, including all schemas and accounts.",
    );
  }
}
