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

function atCaret(markedSource, operation = "list") {
  const cursor = markedSource.indexOf("|");
  const source = markedSource.replace("|", "");
  return {
    source,
    result: completeRule(source, cursor, operation, posts, catalog),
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
