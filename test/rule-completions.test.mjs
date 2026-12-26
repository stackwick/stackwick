import assert from "node:assert/strict";
import { test } from "node:test";
import { completeRule } from "../dashboard/rule-completions.ts";

const field = (name, hidden = false) => ({
  name,
  type: "text",
  hidden,
  required: false,
});
const posts = {
  name: "posts",
  kind: "base",
  isSystem: false,
  fields: [field("id"), field("title"), field("internal", true)],
};
const members = {
  name: "members",
  kind: "auth",
  isSystem: false,
  fields: [field("id"), field("name"), field("email"), field("secret", true)],
};
const admins = {
  name: "__admins",
  kind: "auth",
  isSystem: true,
  fields: [field("id")],
};
const catalog = [posts, members, admins];

function atCaret(
  markedSource,
  operation = "list",
  target = posts,
  collections = catalog,
) {
  const cursor = markedSource.indexOf("|");
  const source = markedSource.replace("|", "");
  return {
    source,
    result: completeRule(source, cursor, operation, target, collections),
  };
}

function labels(source, operation) {
  return atCaret(source, operation).result?.items.map(({ label }) => label);
}

test("request completions suggest only available parameters and writable body fields", () => {
  assert.deepEqual(labels("@req|", "list"), ["@request."]);
  assert.deepEqual(labels("@request.|", "list"), [
    "@request.method",
    "@request.params.",
    "@request.query[",
  ]);
  assert.deepEqual(labels("@request.params.|", "create"), [
    "@request.params.collection",
  ]);
  assert.deepEqual(labels("@request.params.|", "view"), [
    "@request.params.collection",
    "@request.params.id",
  ]);
  assert.deepEqual(labels('@request.query["per|', "list"), [
    '@request.query["perPage"]',
  ]);
  assert.deepEqual(labels("@request.body.t|", "update"), [
    "@request.body.title",
    "@request.body.title:isset",
  ]);
  assert.equal(labels("@request.body.|", "list"), undefined);
  const auth = completeRule("@request.body.", 14, "update", members, catalog);
  assert.ok(auth.items.some(({ label }) => label === "@request.body.name"));
  assert.ok(
    auth.items.every(
      ({ label }) => !label.includes("email") && !label.includes(".id"),
    ),
  );
});

test("rule completion follows operation and lookup visibility", () => {
  assert.deepEqual(labels("@auth.|"), [
    "@auth.id",
    "@auth.collection",
    "@auth.is_admin",
    "@auth.name",
  ]);
  assert.equal(labels("@new.|"), undefined);
  assert.equal(labels("@record.|", "create"), undefined);
  assert.deepEqual(labels("@new.t|", "create"), ["@new.title"]);
  assert.deepEqual(labels("exists(|"), ["posts", "members"]);
  assert.deepEqual(labels("empty(_|"), ["__admins"]);
  assert.deepEqual(labels("exists(members, (members.|))"), [
    "members.id",
    "members.name",
  ]);
  assert.deepEqual(labels("exists(posts, @record.|)"), [
    "@record.id",
    "@record.title",
    "@record.internal",
  ]);
  assert.equal(labels("exists(members, true) && members.|"), undefined);
  assert.equal(
    labels('@record.title = "exists(members, members.|"'),
    undefined,
  );
});

test("caller field suggestions show compatible fields and qualify conflicting types", () => {
  const users = {
    ...members,
    fields: [...members.fields, field("role"), field("tier")],
  };
  const staff = {
    ...members,
    name: "staff",
    fields: [
      { ...field("role"), type: "integer" },
      field("tier"),
      field("private", true),
    ],
  };
  const collections = [
    posts,
    users,
    staff,
    { ...admins, fields: [field("system_field")] },
  ];
  const choices = (marked) =>
    atCaret(marked, "list", posts, collections).result?.items.map(
      ({ label }) => label,
    );
  assert.deepEqual(choices("@auth.r|"), [
    "@auth.members.role",
    "@auth.staff.role",
  ]);
  assert.deepEqual(choices("@auth.t|"), ["@auth.tier"]);
  assert.deepEqual(choices("@auth.members.|"), [
    "@auth.members.id",
    "@auth.members.name",
    "@auth.members.role",
    "@auth.members.tier",
  ]);
  assert.equal(choices("@auth.members.e|"), undefined);
  assert.equal(choices("@auth.staff.p|"), undefined);
  assert.equal(choices("@auth.__admins.|"), undefined);
  assert.equal(choices("@auth.system_|"), undefined);
  const { source, result } = atCaret(
    '@auth.r|ole = "editor"',
    "list",
    posts,
    collections,
  );
  assert.equal(
    source.slice(0, result.from) +
      result.items[0].text +
      source.slice(result.to),
    '@auth.members.role = "editor"',
  );
});

test("relation suggestions follow one hop from an available row scope", () => {
  const relation = (name, target) => ({
    ...field(name),
    type: "relation",
    target,
  });
  const draft = {
    ...posts,
    fields: [
      ...posts.fields,
      relation("author", "members"),
      relation("parent", "posts"),
    ],
  };
  const people = {
    ...members,
    fields: [...members.fields, relation("mentor", "members")],
  };
  const collections = [posts, people, admins];
  const choices = (marked, operation = "list") =>
    atCaret(marked, operation, draft, collections).result?.items.map(
      ({ label }) => label,
    );
  assert.deepEqual(choices("@record.au|"), [
    "@record.author",
    "@record.author.",
  ]);
  assert.deepEqual(choices("@record.author.|"), [
    "@record.author.id",
    "@record.author.name",
    "@record.author.mentor",
  ]);
  assert.deepEqual(choices("@new.author.n|", "create"), ["@new.author.name"]);
  assert.equal(choices("@new.author.|"), undefined);
  assert.equal(choices("@record.author.|", "create"), undefined);
  assert.equal(choices("@record.author.mentor.|"), undefined);
  assert.equal(choices("@record.title.|"), undefined);
  assert.deepEqual(choices("@record.parent.au|"), ["@record.parent.author"]);
  const { source, result } = atCaret(
    "@record.au|thor.name is not null",
    "list",
    draft,
    collections,
  );
  assert.deepEqual(
    result.items.map(({ label }) => label),
    ["@record.author."],
  );
  assert.equal(
    source.slice(0, result.from) +
      result.items[0].text +
      source.slice(result.to),
    source,
  );
});

test("syntax suggestions preserve delimiters and respect rule context", () => {
  assert.deepEqual(labels("@no|"), ["@now"]);
  assert.deepEqual(labels("@new.title:ch|", "update"), ["@new.title:changed"]);
  assert.equal(labels("@new.title:ch|", "create"), undefined);
  assert.equal(labels("@record.title:ch|", "update"), undefined);
  assert.equal(labels("@new.missing:ch|", "update"), undefined);
  assert.deepEqual(labels("@record.title i|"), ["in"]);
  assert.deepEqual(labels('(@record.title = "x") i|'), ["in"]);
  assert.equal(labels("@record.title = i|"), undefined);
  assert.equal(labels('@record.title in ["x", i|'), undefined);
  assert.equal(labels('starts_with("@no|'), undefined);
  assert.deepEqual(labels("!st|"), ["starts_with("]);
  assert.deepEqual(labels("exists(posts, le|"), ["length("]);
  for (const [marked, operation, expected] of [
    ['@record.title i|n ["x"]', "list", '@record.title in ["x"]'],
    ["len|gth(@record.title) <= 120", "list", "length(@record.title) <= 120"],
    ["@new.title:ch|anged && true", "update", "@new.title:changed && true"],
    ["@no|w >= @record.title", "list", "@now >= @record.title"],
  ]) {
    const { source, result } = atCaret(marked, operation);
    assert.equal(
      source.slice(0, result.from) +
        result.items[0].text +
        source.slice(result.to),
      expected,
    );
  }
});

test("auth collection completion replaces the whole name at the caret", () => {
  for (const marked of [
    '@auth.collection = "|members" && true',
    '@auth.collection = |"members" && true',
    '@auth.collection = "mem|bers" && true',
  ]) {
    const { source, result } = atCaret(marked);
    const suggestion = result?.items.find(({ label }) => label === "members");
    assert.ok(suggestion, marked);
    assert.equal(
      source.slice(0, result.from) + suggestion.text + source.slice(result.to),
      '@auth.collection = "members" && true',
      marked,
    );
  }
});
