import { liveAdminSessions } from "../auth/admins";
import type { RequestSession } from "../auth/request-session";
import { liveSessionConditionsSql } from "../auth/sessions";
import { isCatalogTableName } from "../schema/collection-definition";
import type { RequestReference } from "./api-rule-parser";
import { decodeStoredRule } from "./rule-storage";

export type RecordOperation = "list" | "view" | "create" | "update" | "delete";

export interface CompiledRecordRule {
  sql: string;
  bindings: readonly (string | number | null)[];
}

export interface RecordPolicy {
  gate: CompiledRecordRule;
  filter: CompiledRecordRule;
}

const allow: CompiledRecordRule = { sql: "1", bindings: [] };

export interface RuleRequest {
  method: string;
  query: URLSearchParams;
}

function requestValue(
  reference: RequestReference,
  request: RuleRequest,
  collection: string,
  input: { id?: string; body?: unknown },
): string | number | null | undefined {
  switch (reference.part) {
    case "method":
      return request.method;
    case "params":
      return reference.field === "collection" ? collection : (input.id ?? null);
    case "query": {
      const values = request.query.getAll(reference.field);
      // Undefined signals an ambiguous parameter; absence is SQL null.
      return values.length > 1 ? undefined : (values[0] ?? null);
    }
    case "body": {
      const { body } = input;
      const submitted =
        typeof body === "object" &&
        body !== null &&
        !Array.isArray(body) &&
        Object.hasOwn(body, reference.field);
      if (reference.isset) return Number(submitted);
      if (!submitted) return null;
      // The record write validates the submitted values before running the predicate.
      const value = (body as Record<string, unknown>)[reference.field];
      if (typeof value === "boolean") return Number(value);
      if (
        typeof value === "string" ||
        (typeof value === "number" && Number.isFinite(value))
      )
        return value;
      return null;
    }
  }
}

export function resolveRecordPolicy(
  session: RequestSession | null,
  target: {
    name: string;
    kind: "base" | "auth";
    isSystem: boolean;
    rule: string | null;
  },
  operation: RecordOperation,
  request: RuleRequest,
  input: { id?: string; body?: unknown } = {},
): RecordPolicy | "invalid_rule_query" | null {
  const admin = liveAdminPredicate(session);
  if (admin) return { gate: admin, filter: allow };
  // The migrated __admins.create rule guards first-admin setup with empty(__admins).
  // Evaluating it in the insert statement keeps setup atomic; every other
  // system operation still requires a live superuser.
  const firstAdminSetup =
    operation === "create" &&
    target.isSystem &&
    target.name === "__admins" &&
    target.kind === "auth";
  if ((target.isSystem && !firstAdminSetup) || target.rule === null)
    return null;
  const rule = decodeStoredRule(target.rule);
  const bindings: (string | number | null)[] = [];
  let now: string | undefined;
  for (const binding of rule.bindings) {
    if (binding.kind === "literal") {
      const { value } = binding;
      if (
        value === null ||
        typeof value === "string" ||
        (typeof value === "number" && Number.isFinite(value))
      )
        bindings.push(value);
      continue;
    } else if (binding.kind === "now") {
      now ??= new Date().toISOString();
      bindings.push(now);
      continue;
    } else if (binding.kind === "auth") {
      switch (binding.field) {
        case "id":
          bindings.push(session?.recordId ?? null);
          continue;
        case "collection":
          bindings.push(session?.collectionName ?? null);
          continue;
        case "is_admin":
          bindings.push(0);
          continue;
      }
    } else if (binding.kind === "request") {
      const value = requestValue(
        binding.reference,
        request,
        target.name,
        input,
      );
      if (value === undefined) return "invalid_rule_query";
      bindings.push(value);
      continue;
    }
    throw new Error("Unsupported stored API rule binding");
  }
  let gate = allow;
  if (session) {
    const { collectionName, recordId, id, isSystem } = session;
    if (!isCatalogTableName(collectionName, isSystem))
      throw new Error("Invalid auth collection");
    gate = {
      sql: `EXISTS (SELECT 1 FROM __sessions AS sessions
        JOIN "${collectionName}" AS account ON account.id = sessions.record_id
        JOIN __collections AS catalog ON catalog.name = sessions.collection_name
        WHERE sessions.id = ? AND sessions.collection_name = ? AND sessions.record_id = ?
          AND catalog.kind = 'auth' AND catalog.is_system = ? AND ${liveSessionConditionsSql})`,
      bindings: [id, collectionName, recordId, Number(isSystem)],
    };
  }
  return { gate, filter: { sql: rule.sql, bindings } };
}

export function liveAdminPredicate(
  session: RequestSession | null,
): CompiledRecordRule | null {
  if (session?.collectionName !== "__admins" || session.isSystem !== true)
    return null;
  return {
    sql: `EXISTS (${liveAdminSessions} AND sessions.id = ?)`,
    bindings: [session.id],
  };
}
