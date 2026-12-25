import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { compileApiRule } from "../src/authorization/api-rule-compiler.ts";

const run = promisify(execFile);

test("initial migration installs system catalogs and preserves system protection", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "stackwick-rule-migration-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  const target = ["--local", "--persist-to", persist];
  const execute = async (sql) => {
    const { stdout } = await run("wrangler", [
      "d1",
      "execute",
      "DB",
      ...target,
      "--json",
      "--command",
      sql,
    ]);
    return JSON.parse(stdout)[0].results;
  };
  await run("wrangler", ["d1", "migrations", "apply", "DB", ...target]);
  assert.deepEqual(
    JSON.parse(
      (
        await execute(
          "SELECT fields FROM __collections WHERE name = '__admins'",
        )
      )[0].fields,
    ),
    [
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
      {
        name: "email",
        type: "text",
        required: true,
        hidden: true,
        checks: { maxLength: 254 },
      },
      {
        name: "password_verifier",
        type: "text",
        required: true,
        hidden: true,
      },
      {
        name: "name",
        type: "text",
        required: true,
        hidden: false,
        checks: { maxLength: 120 },
      },
      {
        name: "password",
        type: "text",
        required: true,
        hidden: true,
        checks: { minLength: 8, maxLength: 256 },
      },
    ],
  );
  const sessionFields = JSON.parse(
    (
      await execute(
        "SELECT fields FROM __collections WHERE name = '__sessions'",
      )
    )[0].fields,
  );
  assert.deepEqual(
    sessionFields.map(({ name, type }) => [name, type]),
    [
      ["id", "text"],
      ["collection_name", "text"],
      ["record_id", "text"],
      ["token_verifier", "text"],
      ["created_at", "timestamp"],
      ["expires_at", "timestamp"],
      ["revoked_at", "timestamp"],
    ],
  );
  assert.deepEqual(
    await execute(`SELECT name, type FROM pragma_table_info('__sessions')
      WHERE name IN ('created_at', 'expires_at', 'revoked_at') ORDER BY cid`),
    [
      { name: "created_at", type: "TEXT" },
      { name: "expires_at", type: "TEXT" },
      { name: "revoked_at", type: "TEXT" },
    ],
  );
  await execute(
    "INSERT INTO __collections (name, kind) VALUES ('notes', 'base')",
  );

  const read = () =>
    execute(`SELECT name, list_rule, view_rule, create_rule, update_rule, delete_rule
    FROM __collections ORDER BY name`);
  const rows = await read();
  const admins = rows.find(({ name }) => name === "__admins");
  const notes = rows.find(({ name }) => name === "notes");
  const sessions = rows.find(({ name }) => name === "__sessions");
  assert.equal(sessions.list_rule.includes("@auth.is_admin = true"), true);
  assert.deepEqual(notes, {
    name: "notes",
    list_rule: null,
    view_rule: null,
    create_rule: null,
    update_rule: null,
    delete_rule: null,
  });
  const collection = "__admins";
  const catalog = [
    { name: collection, kind: "auth", isSystem: true, fields: [] },
  ];
  for (const operation of ["list", "view", "create", "update", "delete"]) {
    const source =
      operation === "create"
        ? "@auth.is_admin = true || empty(__admins)"
        : "@auth.is_admin = true";
    assert.deepEqual(JSON.parse(admins[`${operation}_rule`]), {
      source,
      compiled: compileApiRule(source, { operation, collection, catalog }),
    });
  }
  assert.deepEqual(await execute("SELECT count(*) AS count FROM __admins"), [
    { count: 0 },
  ]);
  for (const sql of [
    "UPDATE __collections SET fields = '[]' WHERE name = '__admins'",
    "UPDATE __collections SET view_rule = NULL WHERE name = '__admins'",
    "UPDATE __collections SET is_system = 0 WHERE name = '__admins'",
    "DELETE FROM __collections WHERE name = '__admins'",
    "INSERT INTO __collections (name, kind, is_system) VALUES ('__other', 'base', 1)",
    "REPLACE INTO __collections (name, kind) VALUES ('__admins', 'base')",
    "UPDATE OR REPLACE __collections SET name = '__admins' WHERE name = 'notes'",
  ]) {
    await assert.rejects(
      () => execute(sql),
      (error) => {
        assert.match(
          `${error.stdout}\n${error.stderr}`,
          /System collection metadata is read-only/,
        );
        return true;
      },
    );
  }
  const preserved = await read();
  assert.deepEqual(
    preserved.find(({ name }) => name === "__admins"),
    admins,
  );
  assert.deepEqual(
    preserved.find(({ name }) => name === "notes"),
    notes,
  );
});
