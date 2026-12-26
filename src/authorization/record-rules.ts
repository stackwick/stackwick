import { liveAdminSessions } from "../auth/admins";
import type { RequestSession } from "../auth/request-session";
import { liveSessionConditionsSql } from "../auth/sessions";
import {
  type FieldDefinition,
  isCatalogTableName,
  parseAppliedRecordFields,
} from "../schema/collection-definition";
import {
  type CompiledApiRule,
  callerFieldSlot,
  callerRuleField,
} from "./api-rule-compiler";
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
    callerFields: string | null;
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
  const filter = bindRecordRule(
    decodeStoredRule(target.rule),
    session,
    target,
    request,
    input,
  );
  if (filter === "invalid_rule_query") return filter;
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
  return { gate, filter };
}

export function bindRecordRule(
  rule: CompiledApiRule,
  caller: Pick<RequestSession, "collectionName" | "recordId"> | null,
  target: { name: string; callerFields: string | null },
  request: RuleRequest,
  input: { id?: string; body?: unknown } = {},
): CompiledRecordRule | "invalid_rule_query" {
  let sql = rule.sql;
  const bindings: (string | number | null)[] = [];
  let callerFields: FieldDefinition[] | undefined;
  let now: string | undefined;
  for (const [index, binding] of rule.bindings.entries()) {
    if (binding.kind === "literal") {
      const { value } = binding;
      if (
        value === null ||
        typeof value === "string" ||
        (typeof value === "number" && Number.isFinite(value))
      )
        bindings.push(value);
      continue;
    } else if (binding.kind === "caller_field") {
      const slot = `?${callerFieldSlot(index)}`;
      if (!sql.includes(slot))
        throw new Error("Invalid stored caller field binding");
      if (
        caller &&
        target.callerFields !== null &&
        isCatalogTableName(caller.collectionName, false)
      ) {
        callerFields ??= parseAppliedRecordFields(
          "auth",
          JSON.parse(target.callerFields),
        );
        const field = callerRuleField(callerFields, binding.field);
        if (field?.type === binding.type) {
          // The table comes from the verified session, and the field from
          // the same catalog revision checked by the protected statement.
          sql = sql.replace(
            slot,
            `(SELECT rule_caller."${field.name}" FROM "${caller.collectionName}" AS rule_caller WHERE rule_caller.id = ?)`,
          );
          bindings.push(caller.recordId);
          continue;
        }
      }
      bindings.push(null);
      continue;
    } else if (binding.kind === "now") {
      now ??= new Date().toISOString();
      bindings.push(now);
      continue;
    } else if (binding.kind === "auth") {
      switch (binding.field) {
        case "id":
          bindings.push(caller?.recordId ?? null);
          continue;
        case "collection":
          bindings.push(caller?.collectionName ?? null);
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
  return { sql, bindings };
}

export function liveAdminPredicate(
  session: RequestSession | null,
): CompiledRecordRule | null {
  if (session?.collectionName !== "__admins" || session.isSystem !== true)
    return null;
  return liveAdminRuleGate(session.id);
}

export function liveAdminRuleGate(sessionId: string): CompiledRecordRule {
  return {
    sql: `EXISTS (${liveAdminSessions} AND sessions.id = ?)`,
    bindings: [sessionId],
  };
}
