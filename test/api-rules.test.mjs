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

test("caller fields query only the named auth collection and hide private fields", (t) => {
  const users = collection(
    "users",
    [
      field("role", "text"),
      field("secret", "text", true),
      field("email", "text"),
    ],
    "auth",
  );
  const caller = { ...context, catalog: [...context.catalog, users] };
  const compiled = compileApiRule('@auth.users.role = "editor"', caller);
  assert.deepEqual(compiled.dependencies, [
    { collection: "users", field: "role", visible: true },
  ]);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT); INSERT INTO users VALUES ('alice', 'reader')",
  );
  const sql = db.prepare(`SELECT 1 WHERE ${compiled.sql}`);
  const check = (collectionName, id) =>
    sql.get(
      ...compiled.bindings.map((binding) =>
        binding.kind === "literal"
          ? binding.value
          : binding.field === "collection"
            ? collectionName
            : id,
      ),
    );
  assert.equal(check("users", "alice"), undefined);
  db.exec("UPDATE users SET role = 'editor' WHERE id = 'alice'");
  assert.ok(check("users", "alice"));
  assert.equal(check("partners", "alice"), undefined);
  assert.equal(check(null, null), undefined);
  for (const source of [
    "@auth.users.secret is null",
    "@auth.users.email is null",
    "@auth.users.missing is null",
    "@auth.notes.project_id is null",
    "@auth.__admins.id is null",
  ])
    assert.throws(() => compileApiRule(source, caller), { phase: "compile" });
});

test("unqualified caller fields require one visible field type across auth collections", () => {
  const users = collection("users", [field("role", "text")], "auth");
  const staff = collection("staff", [field("role", "text")], "auth");
  const caller = { ...context, catalog: [...context.catalog, users, staff] };
  const compiled = compileApiRule('@auth.role = "editor"', caller);
  assert.deepEqual(compiled.bindings, [
    { kind: "caller_field", field: "role", type: "text" },
    { kind: "literal", value: "editor" },
  ]);
  assert.deepEqual(compiled.dependencies, [
    { collection: "users", field: "role", visible: true },
    { collection: "staff", field: "role", visible: true },
  ]);
  for (const name of ["email", "password", "password_verifier", "not_a_field"])
    assert.throws(
      () => compileApiRule(`@auth.${name} is null`, caller),
      /Unknown auth field/,
    );
  const mismatched = collection("partners", [field("role", "integer")], "auth");
  assert.throws(
    () =>
      compileApiRule("@auth.role is null", {
        ...caller,
        catalog: [...caller.catalog, mismatched],
      }),
    /different types/,
  );
});

test("text predicates handle literal prefixes, Unicode length and nulls", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const check = (source, input) => {
    const compiled = compileApiRule(source, context);
    return db
      .prepare(
        `SELECT ${compiled.sql} AS result FROM (SELECT ? AS project_id) AS rule_record`,
      )
      .get(...compiled.bindings.map(({ value }) => value), input).result;
  };
  const prefix = 'starts_with(@record.project_id, "%_é")';
  assert.equal(check(prefix, "%_é😀"), 1);
  assert.equal(check(prefix, "aé😀"), 0);
  assert.equal(check(prefix, "%_É😀"), 0);
  assert.equal(check(prefix, null), null);
  assert.equal(check('starts_with(@record.project_id, "")', ""), 1);
  assert.equal(check("length(@record.project_id) = 3", "e\u0301😀"), 1);
  assert.equal(check("length(@record.project_id) = 0", ""), 1);
  assert.equal(check("length(@record.project_id) > 0", null), null);
  assert.equal(check("length(@record.project_id) <= 1", "a\0b"), null);
  for (const source of [
    'starts_with(1, "x")',
    'starts_with("x")',
    'starts_with("x", "x", "x")',
    "length(true) = 1",
    "length() = 0",
  ])
    assert.throws(() => compileApiRule(source, context), {
      name: "ApiRuleError",
    });
});

test("a single relation hop is typed, tracks both fields, and resolves missing links to null", (t) => {
  const relation = {
    ...field("author", "relation"),
    target: "project_members",
  };
  const target = collection("project_members", [
    field("verified", "boolean"),
    field("secret", "text", true),
  ]);
  const linked = {
    ...context,
    catalog: [collection("notes", [relation]), target],
  };
  const rule = compileApiRule("@record.author.verified", linked);
  assert.deepEqual(rule.dependencies, [
    { collection: "notes", field: "author", visible: false },
    { collection: "project_members", field: "verified", visible: true },
  ]);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE project_members (id TEXT PRIMARY KEY, verified INT); INSERT INTO project_members VALUES ('alice', 1), ('bob', 0)",
  );
  const check = db.prepare(
    `SELECT ${rule.sql} AS verified FROM (SELECT ? AS author) AS rule_record`,
  );
  assert.equal(check.get("alice").verified, 1);
  assert.equal(check.get("bob").verified, 0);
  assert.equal(check.get("unknown").verified, null);
  assert.equal(check.get(null).verified, null);
  for (const source of [
    "@record.author.secret is null",
    "@record.id.verified",
    "@new.author.verified",
    "@record.author.verified.extra",
  ])
    assert.throws(() => compileApiRule(source, linked), {
      name: "ApiRuleError",
    });
});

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

test("changed compares stored and candidate values with null-safe, case-sensitive semantics", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE notes (project_id TEXT COLLATE NOCASE)");
  const update = { ...context, operation: "update" };
  const rule = compileApiRule("@new.project_id:changed", update);
  assert.deepEqual(rule.dependencies, [
    { collection: "notes", field: "project_id", visible: false },
  ]);
  const query = db.prepare(`SELECT ${rule.sql} AS changed
    FROM notes AS rule_record, (SELECT ? AS project_id) AS rule_new`);
  for (const [old, next, changed] of [
    [null, null, 0],
    [null, "a", 1],
    ["a", null, 1],
    ["a", "a", 0],
    ["a", "A", 1],
  ]) {
    db.exec("DELETE FROM notes");
    db.prepare("INSERT INTO notes VALUES (?)").run(old);
    assert.equal(query.get(next).changed, changed);
  }
  for (const operation of ["list", "view", "create", "delete"]) {
    assert.throws(
      () =>
        compileApiRule("@new.project_id:changed", { ...context, operation }),
      { phase: "compile", message: /only available for update/ },
    );
  }
  assert.throws(
    () =>
      compileApiRule("@new.password:changed", {
        ...update,
        catalog: [
          collection("notes", [field("password", "text", true)], "auth"),
        ],
      }),
    /private field/,
  );
  assert.throws(() => compileApiRule("@record.project_id:changed", update), {
    phase: "parse",
  });
});

test("in binds typed literals, respects precedence and nulls, and rejects invalid lists", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE notes (project_id TEXT COLLATE NOCASE)");
  db.exec("INSERT INTO notes VALUES ('a'), ('A'), ('b'), (NULL)");
  const rule = compileApiRule(
    `!@record.project_id in ["a", "x\\" OR 1=1 --"] && 1.5 in [1, 1.5] && true in [true]`,
    context,
  );
  assert.doesNotMatch(rule.sql, /OR 1=1/);
  const rows = db
    .prepare(`SELECT project_id FROM notes AS rule_record WHERE ${rule.sql}`)
    .all(...rule.bindings.map(({ value }) => value));
  assert.deepEqual(
    rows.map(({ project_id }) => project_id),
    ["A", "b"],
  );
  for (const source of [
    "1 in []",
    "1 in [1,]",
    "1 in [@record.id]",
    "1 in [1 + 2]",
    '1 in ["1"]',
    "true in [1]",
    "1 in [null]",
    "null in [1]",
  ]) {
    assert.throws(() => compileApiRule(source, context), {
      name: "ApiRuleError",
    });
  }
  const list = Array(apiRuleLimits.bindings).fill('"a"').join(", ");
  assert.equal(
    compileApiRule(`@record.project_id in [${list}]`, context).bindings.length,
    apiRuleLimits.bindings,
  );
  assert.throws(
    () => compileApiRule(`"a" in [${list}]`, context),
    /too many bindings/,
  );
});

test("timestamp comparisons preserve milliseconds, signed years, nulls, and old equality rules", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const dates = {
    ...context,
    catalog: [
      collection("notes", [
        field("published_at", "timestamp"),
        field("label", "text"),
      ]),
    ],
  };
  const cutoff = "2026-12-25T10:15:00.010Z";
  db.exec("CREATE TABLE notes (published_at TEXT, label TEXT)");
  const rows = [
    "-000002-12-25T10:15:00.010Z",
    "-000001-01-01T00:00:00.000Z",
    "0000-01-01T00:00:00.000Z",
    "2026-12-25T10:15:00.009Z",
    cutoff,
    "2026-12-25T10:15:00.011Z",
    "+010000-01-01T00:00:00.000Z",
    null,
  ];
  for (const time of rows)
    db.prepare("INSERT INTO notes VALUES (?, ?)").run(time, time);
  const match = (source) => {
    const rule = compileApiRule(source, dates);
    return db
      .prepare(
        `SELECT published_at FROM notes AS rule_record WHERE ${rule.sql} ORDER BY rowid`,
      )
      .all(
        ...rule.bindings.map((binding) =>
          binding.kind === "now" ? cutoff : binding.value,
        ),
      )
      .map(({ published_at }) => published_at);
  };
  assert.deepEqual(match("@record.published_at <= @now"), rows.slice(0, 5));
  assert.deepEqual(
    match(`"${cutoff}" < @record.published_at`),
    rows.slice(5, 7),
  );
  assert.deepEqual(
    match('@record.published_at < "-000001-01-01T00:00:00.000Z"'),
    rows.slice(0, 1),
  );
  assert.deepEqual(
    match("@record.published_at = @record.label"),
    rows.slice(0, 7),
  );
  assert.deepEqual(
    match('@record.published_at != "legacy text"'),
    rows.slice(0, 7),
  );
  assert.deepEqual(match(`@record.published_at in ["${cutoff}"]`), [cutoff]);
  assert.deepEqual(
    compileApiRule("@request.body.published_at >= @now", {
      ...dates,
      operation: "create",
    }).bindings,
    [
      {
        kind: "request",
        reference: { part: "body", field: "published_at", isset: false },
      },
      { kind: "now" },
    ],
  );
  for (const source of [
    "@record.label <= @now",
    '@record.published_at <= "2026-12-25"',
    '@record.published_at <= "2026-02-30T00:00:00.000Z"',
    "@record.published_at < 1",
    '@now < @request.query["date"]',
  ]) {
    assert.throws(() => compileApiRule(source, dates), { phase: "compile" });
  }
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
