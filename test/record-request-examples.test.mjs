import assert from "node:assert/strict";
import { test } from "node:test";
import { recordRequestCurl } from "../dashboard/record-request-examples.ts";

const origin = "https://stackwick.test";

test("record request examples use the collection's routes and writable fields", () => {
  const notes = {
    name: "notes",
    kind: "base",
    fields: [
      { name: "id", type: "text" },
      { name: "created_at", type: "timestamp", generated: "onCreate" },
      { name: "title", type: "text", checks: { oneOf: ["What's new"] } },
      { name: "author", type: "relation", target: "users" },
    ],
  };
  for (const [operation, method, suffix] of [
    ["list", "GET", "?page=1&perPage=25"],
    ["view", "GET", "/RECORD_ID"],
    ["create", "POST", ""],
    ["update", "PATCH", "/RECORD_ID"],
    ["delete", "DELETE", "/RECORD_ID"],
  ]) {
    const command = recordRequestCurl(origin, notes, operation);
    assert.ok(
      command.startsWith(
        `curl --request ${method} '${origin}/api/collections/notes/records${suffix}'`,
      ),
    );
    assert.ok(command.includes("--header 'Authorization: Bearer YOUR_TOKEN'"));
    if (operation === "create" || operation === "update") {
      assert.ok(command.includes("--header 'Content-Type: application/json'"));
      assert.ok(command.includes(`"title": "What'\\''s new"`));
      assert.doesNotMatch(command, /"id"|"created_at"/);
      assert.equal(
        command.includes('"author": "RELATED_RECORD_ID"'),
        operation === "create",
      );
    } else {
      assert.doesNotMatch(command, /--data-binary/);
    }
  }
  assert.equal(
    recordRequestCurl(origin, { ...notes, fields: [] }, "update"),
    null,
  );
});

test("auth and session examples show inputs without verifier fields", () => {
  const auth = {
    name: "__admins",
    kind: "auth",
    fields: ["email", "password_verifier", "password", "name"].map((name) => ({
      name,
      type: "text",
    })),
  };
  const create = recordRequestCurl(origin, auth, "create");
  assert.match(create, /"email": "USER_EMAIL"/);
  assert.match(create, /"password": "USER_PASSWORD"/);
  assert.doesNotMatch(create, /password_verifier/);
  assert.doesNotMatch(
    recordRequestCurl(origin, auth, "update"),
    /"email"|"password"/,
  );

  const sessions = {
    name: "__sessions",
    kind: "base",
    fields: [
      { name: "collection_name", type: "text" },
      { name: "record_id", type: "text" },
      { name: "token_verifier", type: "text" },
      { name: "expires_at", type: "timestamp" },
    ],
  };
  const sessionCreate = recordRequestCurl(origin, sessions, "create");
  assert.match(sessionCreate, /"record_id": "ACCOUNT_RECORD_ID"/);
  assert.doesNotMatch(sessionCreate, /token_verifier/);
  assert.match(recordRequestCurl(origin, sessions, "update"), /"expires_at"/);
  assert.doesNotMatch(
    recordRequestCurl(origin, sessions, "update"),
    /"collection_name"|"record_id"/,
  );
});
