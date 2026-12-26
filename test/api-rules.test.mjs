import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { compileApiRule } from "../src/authorization/api-rule-compiler.ts";
import {
  apiRuleLimits,
  lexApiRule,
} from "../src/authorization/api-rule-lexer.ts";
import { parseApiRule } from "../src/authorization/api-rule-parser.ts";

const field = (name, type, hidden = false) => ({
  name,
  type,
  required: false,
  hidden,
});
const collection = (name, fields, kind = "base", isSystem = false) => ({
  name,
  kind,
  isSystem,
  fields,
});
const notes = collection("notes", [field("project_id", "text")]);
const members = collection("project_members", [
  field("project_id", "text"),
  field("user_id", "text"),
]);
const context = {
  operation: "list",
  collection: "notes",
  catalog: [notes, members],
};

test("compiles a deterministic, correlated membership predicate", (t) => {
  const source = `@auth.collection = "users" &&
    exists(project_members, project_members.project_id = @record.project_id &&
      project_members.user_id = @auth.id)`;
  const compiled = compileApiRule(source, context);
  assert.deepEqual(compiled, compileApiRule(source, structuredClone(context)));
  assert.deepEqual(compiled.bindings, [
    { kind: "auth", field: "collection" },
    { kind: "literal", value: "users" },
    { kind: "auth", field: "id" },
  ]);
  assert.deepEqual(compiled.dependencies, [
    { collection: "project_members" },
    { collection: "project_members", field: "project_id", visible: true },
    { collection: "notes", field: "project_id", visible: false },
    { collection: "project_members", field: "user_id", visible: true },
  ]);

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE notes (project_id TEXT);
    CREATE TABLE project_members (project_id TEXT, user_id TEXT);
    INSERT INTO notes VALUES ('a'), ('b');
    INSERT INTO project_members VALUES ('a', 'alice'), ('b', 'bob');
  `);
  const select = db.prepare(`
    SELECT project_id FROM notes AS rule_record WHERE ${compiled.sql}
  `);
  assert.deepEqual(
    select.all("users", "users", "alice").map((r) => r.project_id),
    ["a"],
  );
  assert.deepEqual(select.all("partners", "users", "alice"), []);
  assert.deepEqual(select.all(null, "users", null), []);
});

test("lexes JSON literals with offsets and parses documented precedence", () => {
  assert.deepEqual(lexApiRule('  "a\\n" != -1.5e+1'), [
    { kind: "string", value: "a\n", offset: 2 },
    { kind: "symbol", value: "!=", offset: 8 },
    { kind: "number", value: -15, offset: 11 },
    { kind: "end", offset: 18 },
  ]);
  const root = parseApiRule("true || false && !1 = 2");
  assert.equal(root.operator, "||");
  assert.equal(root.right.operator, "&&");
  assert.equal(root.right.right.kind, "not");
  assert.equal(root.right.right.operand.operator, "=");
});

test("request references are typed, operation-scoped, and bound as data", () => {
  const rule = compileApiRule(
    '@request.body.project_id:isset && @request.body.project_id = @request.query["perPage"]',
    { ...context, operation: "update" },
  );
  assert.deepEqual(rule.bindings, [
    {
      kind: "request",
      reference: { part: "body", field: "project_id", isset: true },
    },
    {
      kind: "request",
      reference: { part: "body", field: "project_id", isset: false },
    },
    { kind: "request", reference: { part: "query", field: "perPage" } },
  ]);
  assert.deepEqual(rule.dependencies, [
    { collection: "notes", field: "project_id", visible: false },
  ]);
  assert.doesNotMatch(rule.sql, /perPage/);
  assert.throws(
    () => compileApiRule('@request.params.id = "a"', context),
    /not available/,
  );
  assert.throws(
    () => compileApiRule("@request.body.project_id:isset", context),
    /only available for create and update/,
  );
  const auth = collection("users", [field("password", "text", true)], "auth");
  const update = { collection: "users", operation: "update", catalog: [auth] };
  assert.throws(
    () => compileApiRule("@request.body.password:isset", update),
    /private field/,
  );
  assert.throws(
    () => compileApiRule("@request.body.id:isset", update),
    /not writable/,
  );
  assert.throws(
    () =>
      compileApiRule('@request.headers["Authorization"] is not null', context),
    /Unknown request field/,
  );
});

test("compiled predicates preserve SQL null logic, numeric types and case-sensitive text", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE notes (project_id TEXT COLLATE NOCASE); INSERT INTO notes VALUES (NULL), ('A'), ('a');",
  );
  const count = (source) => {
    const rule = compileApiRule(source, context);
    return db
      .prepare(
        `SELECT count(*) AS n FROM notes AS rule_record WHERE ${rule.sql}`,
      )
      .get(...rule.bindings.map((binding) => binding.value)).n;
  };
  assert.equal(count('!@record.project_id = "a"'), 1);
  assert.equal(
    count('@record.project_id is null || @record.project_id = "a"'),
    2,
  );
  assert.equal(count("@record.project_id is not null && -2 < 1.5"), 2);
  assert.equal(count("true || false && null is not null"), 3);
  assert.equal(count('@record.project_id = "a\\" OR 1=1 --"'), 0);
});

test("compiles current and candidate rows independently for an update", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const rule = compileApiRule(
    "@record.project_id = @auth.id && @new.project_id = @record.project_id",
    {
      ...context,
      operation: "update",
    },
  );
  const query =
    db.prepare(`SELECT 1 FROM (SELECT 'alice' AS project_id) AS rule_record,
    (SELECT ? AS project_id) AS rule_new WHERE ${rule.sql}`);
  assert.ok(query.get("alice", "alice"));
  assert.equal(query.get("bob", "alice"), undefined);
  assert.equal(query.get("alice", "bob"), undefined);
});

test("rejects invalid syntax, types, scopes and lookups with source offsets", () => {
  const admins = collection("__admins", [], "auth", true);
  const lookup = collection(
    "project_members",
    [...members.fields, field("secret", "text", true), field("email", "text")],
    "auth",
  );
  const catalog = [notes, lookup, admins];
  for (const [source, phase, message] of [
    ['"bad\\q"', "lex", /Invalid string/],
    ["9007199254740992 = 0", "lex", /out of range/],
    ["1 = 2 = 3", "parse", /Unexpected token/],
    ["exists(project_members as m, true)", "parse", /Expected ','/],
    ["true && 1", "compile", /boolean/],
    ['1 = "1"', "compile", /comparison types/],
    ['"a" < "b"', "compile", /comparison types/],
    ["@record.id != null", "compile", /is null/],
    ["@new.id is null", "compile", /Scope/],
    ["project_members.id is null", "compile", /Scope/],
    ["@auth.email is null", "compile", /Unknown auth field/],
    ["@record.missing is null", "compile", /Unknown or private/],
    ["exists(__admins, true)", "compile", /application collection/],
    ["exists(missing, true)", "compile", /application collection/],
    [
      "exists(project_members, project_members.secret is null)",
      "compile",
      /hidden/,
    ],
    [
      "exists(project_members, project_members.email is null)",
      "compile",
      /private/,
    ],
    ["exists(project_members, exists(notes, true))", "compile", /Nested/],
    ["exists(project_members, empty(notes))", "compile", /Nested/],
    ["empty(missing)", "compile", /registered collection/],
    ["empty(__sessions)", "compile", /registered collection/],
  ]) {
    assert.throws(() => compileApiRule(source, { ...context, catalog }), {
      phase,
      message,
    });
  }
  assert.throws(() => compileApiRule("true && @new.id is null", context), {
    offset: 8,
  });
  assert.throws(
    () =>
      compileApiRule("@record.id is null", { ...context, operation: "create" }),
    { phase: "compile" },
  );
});

test("bounds rule source, token count, nesting and generated bindings", () => {
  assert.throws(() => lexApiRule(" ".repeat(apiRuleLimits.source + 1)), {
    phase: "lex",
  });
  assert.throws(() => lexApiRule("!".repeat(apiRuleLimits.tokens + 1)), {
    phase: "lex",
  });
  assert.throws(
    () => parseApiRule(`${"!".repeat(apiRuleLimits.nesting + 1)}true`),
    { phase: "parse" },
  );
  const flat = Array(apiRuleLimits.bindings).fill("true").join(" || ");
  assert.equal(
    compileApiRule(flat, context).bindings.length,
    apiRuleLimits.bindings,
  );
  assert.throws(() => compileApiRule(`${flat} || false`, context), {
    phase: "compile",
    message: /too many bindings/,
  });
});

test("empty can guard a conditional insert into an application collection", (t) => {
  const rule = compileApiRule("empty(notes)", {
    ...context,
    operation: "create",
  });
  assert.deepEqual(rule.dependencies, [{ collection: "notes" }]);
  assert.deepEqual(rule.bindings, []);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE notes (id TEXT PRIMARY KEY)");
  const insert = db.prepare(
    `INSERT INTO notes SELECT ? WHERE ${rule.sql} RETURNING id`,
  );
  assert.equal(insert.get("first").id, "first");
  assert.equal(insert.get("second"), undefined);
});

test("empty can check another registered collection, including __admins", (t) => {
  const rule = compileApiRule("empty(project_members) && empty(__admins)", {
    ...context,
    catalog: [...context.catalog, collection("__admins", [], "auth", true)],
  });
  assert.deepEqual(rule.dependencies, [
    { collection: "project_members" },
    { collection: "__admins" },
  ]);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE project_members (id TEXT); CREATE TABLE __admins (id TEXT)",
  );
  const allowed = db.prepare(`SELECT 1 WHERE ${rule.sql}`);
  assert.ok(allowed.get());
  db.exec("INSERT INTO project_members VALUES ('member')");
  assert.equal(allowed.get(), undefined);
  db.exec("DELETE FROM project_members; INSERT INTO __admins VALUES ('admin')");
  assert.equal(allowed.get(), undefined);
});
