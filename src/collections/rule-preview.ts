import { compileApiRule } from "../authorization/api-rule-compiler";
import {
  bindRecordRule,
  liveAdminRuleGate,
} from "../authorization/record-rules";
import { parseRecordPage } from "../records/pagination";
import { listCollectionRecords, viewCollectionRecord } from "../records/read";
import type { CollectionSchemaDatabase } from "../schema/apply-collection";
import {
  isCatalogTableName,
  parseAppliedRecordFields,
} from "../schema/collection-definition";
import { readCollectionCatalog } from "./catalog";

interface RulePreviewFields {
  revision: string;
  source: string | null;
  caller: { collectionName: string; recordId: string } | null;
  query: URLSearchParams;
}

type RulePreview = RulePreviewFields &
  ({ operation: "list" } | { operation: "view"; recordId: string });

export function parseRulePreview(input: unknown): RulePreview | null {
  if (typeof input !== "object" || !input || Array.isArray(input)) return null;
  const { revision, source, caller, operation, recordId, query } =
    input as Record<string, unknown>;
  if (
    typeof revision !== "string" ||
    !revision ||
    (typeof source !== "string" && source !== null) ||
    (query !== undefined && typeof query !== "string")
  )
    return null;
  let actor: RulePreviewFields["caller"] = null;
  if (caller !== null) {
    if (
      !caller ||
      typeof caller !== "object" ||
      !("collection" in caller) ||
      typeof caller.collection !== "string" ||
      !("id" in caller) ||
      typeof caller.id !== "string" ||
      !caller.id
    )
      return null;
    actor = { collectionName: caller.collection, recordId: caller.id };
  }
  const fields = {
    revision,
    source: source?.trim() ? source : null,
    caller: actor,
    query: new URLSearchParams(query),
  };
  if (operation === "list") return { ...fields, operation };
  if (operation === "view" && typeof recordId === "string" && recordId)
    return { ...fields, operation, recordId };
  return null;
}

export async function previewCollectionRule(
  db: CollectionSchemaDatabase,
  sessionId: string,
  collection: string,
  input: RulePreview,
) {
  const { revision, collections } = await readCollectionCatalog(db);
  if (revision !== input.revision) return "schema_conflict";
  const catalog = collections.map((entry) => ({
    ...entry,
    fields: parseAppliedRecordFields(entry.kind, entry.fields),
  }));
  const target = catalog.find(({ name }) => name === collection);
  if (!target) return "collection_not_found";
  if (target.isSystem || !isCatalogTableName(target.name, false))
    return "invalid_rule_preview";
  const compiled =
    input.source === null
      ? null
      : compileApiRule(input.source, {
          collection,
          operation: input.operation,
          catalog,
        });

  const { caller } = input;
  const actor =
    caller && catalog.find(({ name }) => name === caller.collectionName);
  let accountGuard = { sql: "1", bindings: [] as string[] };
  if (caller) {
    if (
      actor?.kind !== "auth" ||
      actor.isSystem ||
      !isCatalogTableName(actor.name, false)
    )
      return "invalid_rule_preview";
    accountGuard = {
      sql: `EXISTS (SELECT 1 FROM "${actor.name}" WHERE id = ?)`,
      bindings: [caller.recordId],
    };
    const exists = await db
      .prepare(`SELECT ${accountGuard.sql} AS present`)
      .bind(...accountGuard.bindings)
      .first<{ present: number }>();
    if (!exists?.present) return "invalid_rule_preview";
  }

  const recordTarget = {
    name: target.name,
    kind: target.kind,
    catalogFields: target.fields,
    revision,
  };
  const filter =
    compiled === null
      ? { sql: "0", bindings: [] }
      : bindRecordRule(
          compiled,
          caller,
          {
            name: target.name,
            callerFields: actor ? JSON.stringify(actor.fields) : null,
          },
          { method: "GET", query: input.query },
          { id: input.operation === "view" ? input.recordId : undefined },
        );
  if (filter === "invalid_rule_query") return filter;
  // Only the operator needs a session. Check the selected account again in
  // the read snapshot so a concurrent deletion cannot grant access.
  const policy = {
    gate: liveAdminRuleGate(sessionId),
    filter: {
      sql: `(${accountGuard.sql}) AND (${filter.sql})`,
      bindings: [...accountGuard.bindings, ...filter.bindings],
    },
  };
  if (input.operation === "view") {
    const record = await viewCollectionRecord(
      db,
      recordTarget,
      input.recordId,
      policy,
    );
    if (record === "unauthorized" || record === "schema_conflict")
      return record;
    return {
      operation: input.operation,
      allowed: record !== "record_not_found",
    };
  }
  const pagination = parseRecordPage(
    input.query.get("page") ?? undefined,
    input.query.get("perPage") ?? undefined,
  );
  if (pagination.issues) return "invalid_pagination";
  const page = await listCollectionRecords(
    db,
    recordTarget,
    pagination.value,
    policy,
  );
  if (typeof page === "string") return page;
  return { operation: input.operation, page };
}
