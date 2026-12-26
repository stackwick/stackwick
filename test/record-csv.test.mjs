import assert from "node:assert/strict";
import { test } from "node:test";
import { exportRecordCsv } from "../dashboard/record-csv.ts";

const field = (name, options = {}) => ({
  name,
  type: "text",
  hidden: false,
  required: false,
  ...options,
});

const schema = {
  revision: "revision-one",
  collection: {
    name: "members",
    kind: "auth",
    isSystem: false,
    fields: [
      field("id"),
      field("created_at", { generated: "onCreate", type: "timestamp" }),
      field("name"),
      field("score", { type: "real" }),
      field("internal", { hidden: true }),
      field("email"),
      field("password_verifier"),
    ],
  },
};

test("CSV exports all matching pages in server order with visible fields and escaped text", async () => {
  const options = {
    filter: { field: "score", value: -1 },
    sort: { field: "name", direction: "desc" },
  };
  const records = Array.from({ length: 30 }, (_, i) => ({
    id: `r${30 - i}`,
    name: `Record ${30 - i}`,
    score: -1,
    internal: "hidden",
    email: "private",
    created_at: null,
  }));
  records[26].name = 'a, "quote"\nnew line';
  records[27].name = "  =1+1";
  records[28].name = "\ttext";
  const signal = new AbortController().signal;
  const pages = [];
  const api = {
    async getCollection(collection, input) {
      assert.equal(collection, "members");
      assert.equal(input.signal, signal);
      return schema;
    },
    async listRecords(collection, input) {
      assert.equal(collection, "members");
      assert.deepEqual(input, { ...options, page: input.page, signal });
      pages.push(input.page);
      const offset = (input.page - 1) * 25;
      return {
        page: input.page,
        perPage: 25,
        totalItems: 30,
        totalPages: 2,
        items: records.slice(offset, offset + 25),
      };
    },
  };
  const csv = await exportRecordCsv(api, "members", options, signal);
  assert.deepEqual(pages, [1, 2]);
  const rows = records.map(({ id, name }) => `${id},${name},-1,\r\n`);
  rows[26] = 'r4,"a, ""quote""\nnew line",-1,\r\n';
  rows[27] = "r3,'  =1+1,-1,\r\n";
  rows[28] = "r2,'\ttext,-1,\r\n";
  assert.equal(
    await csv.text(),
    `id,name,score,created_at\r\n${rows.join("")}`,
  );
});

test("CSV discards an export if rows or the schema change between requests", async () => {
  const signal = new AbortController().signal;
  const first = {
    page: 1,
    perPage: 1,
    totalItems: 2,
    totalPages: 2,
    items: [{ id: "one" }],
  };
  for (const [second, laterSchema] of [
    [{ ...first, page: 2, totalItems: 1, totalPages: 1, items: [] }, schema],
    [{ ...first, page: 2 }, schema],
    [
      { ...first, page: 2, items: [{ id: "two" }] },
      { ...schema, revision: "revision-two" },
    ],
  ]) {
    let schemaReads = 0;
    const api = {
      getCollection: async () => (schemaReads++ === 0 ? schema : laterSchema),
      listRecords: async (_, { page }) => (page === 1 ? first : second),
    };
    await assert.rejects(
      exportRecordCsv(api, "members", {}, signal),
      /changed during export/,
    );
  }
});
