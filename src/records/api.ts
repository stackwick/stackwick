import {
  parseAccountCreateInput,
  parseAccountUpdateInput,
} from "../auth/account-input";
import { createAuthAccount, updateAuthAccount } from "../auth/accounts";
import type { RequestSession } from "../auth/request-session";
import { createSessionRecord } from "../auth/sessions";
import {
  liveAdminPredicate,
  type RuleRequest,
  resolveRecordPolicy,
} from "../authorization/record-rules";
import { readRecordCollectionWithRule } from "../collections/catalog";
import type { CollectionSchemaDatabase } from "../schema/apply-collection";
import type { InputIssue } from "../validation";
import type { RecordListOptions } from "./list-options";
import type { RecordPage } from "./pagination";
import type { RecordColumns } from "./projection";
import {
  type RecordList,
  viewCollectionRecord as readCollectionRecord,
  listCollectionRecords as readCollectionRecords,
} from "./read";
import {
  type CreateRecordResult,
  createBaseRecord,
  type DeleteRecordResult,
  deleteCollectionRecord as deleteRecord,
  type UpdateRecordResult,
  updateBaseRecord,
} from "./write";

export interface CollectionRequestContext {
  db: CollectionSchemaDatabase;
  session: RequestSession | null;
  passwordPepper: string | undefined;
  ruleRequest: RuleRequest;
}

export type RecordApiError =
  | "collection_not_found"
  | "record_not_found"
  | "invalid_record"
  | "invalid_credentials"
  | "invalid_pagination"
  | "invalid_list_query"
  | "invalid_rule_query"
  | "create_conflict"
  | "update_conflict"
  | "schema_conflict"
  | "last_admin"
  | "relation_conflict"
  | "unauthorized";

export type RecordApiResult<T> =
  | { status: "ok"; value: T; created?: boolean }
  | { status: "deleted" }
  | { status: "error"; error: RecordApiError; details?: readonly InputIssue[] };

export type CollectionRecord = RecordColumns & Record<string, unknown>;

function failure<T>(
  error: RecordApiError,
  details?: readonly InputIssue[],
): RecordApiResult<T> {
  return { status: "error", error, details };
}

function missingCollection(session: RequestSession | null): RecordApiError {
  return liveAdminPredicate(session) ? "collection_not_found" : "unauthorized";
}

export async function createCollectionRecord(
  request: CollectionRequestContext,
  collectionName: string,
  body: unknown,
): Promise<RecordApiResult<CollectionRecord>> {
  const target = await readRecordCollectionWithRule(
    request.db,
    collectionName,
    "create",
    request.session?.collectionName,
  );
  if (!target) return failure(missingCollection(request.session));
  const policy = resolveRecordPolicy(
    request.session,
    target,
    "create",
    request.ruleRequest,
    { body },
  );
  if (policy === "invalid_rule_query") return failure(policy);
  if (!policy) return failure("unauthorized");
  const { gate, filter } = policy;
  const rule = {
    sql: `(${gate.sql}) AND (${filter.sql})`,
    bindings: [...gate.bindings, ...filter.bindings],
  };

  let result: CreateRecordResult;
  if (target.name === "__sessions") {
    result = await createSessionRecord(request.db, target, body, rule);
  } else if (target.kind === "auth") {
    const input = parseAccountCreateInput(
      body,
      target.catalogFields,
      target.fields,
    );
    if ("issues" in input)
      return failure(
        input.invalidCredentials ? "invalid_credentials" : "invalid_record",
        input.issues,
      );
    result = await createAuthAccount(
      request.db,
      target,
      input.value,
      rule,
      request.passwordPepper,
    );
  } else {
    result = await createBaseRecord(request.db, target, body, rule);
  }
  switch (result.status) {
    case "created":
      return { status: "ok", value: result.record, created: true };
    case "missing":
      return failure("collection_not_found");
    case "invalid":
      return failure("invalid_record", result.issues);
    case "conflict":
      return failure("create_conflict");
    case "unauthorized":
      return failure("unauthorized");
  }
}

export async function listCollectionRecords(
  request: CollectionRequestContext,
  collectionName: string,
  page: RecordPage,
  options: RecordListOptions,
): Promise<RecordApiResult<RecordList>> {
  const target = await readRecordCollectionWithRule(
    request.db,
    collectionName,
    "list",
    request.session?.collectionName,
  );
  if (!target) return failure(missingCollection(request.session));
  const rule = resolveRecordPolicy(
    request.session,
    target,
    "list",
    request.ruleRequest,
  );
  if (rule === "invalid_rule_query") return failure(rule);
  if (!rule) return failure("unauthorized");

  const result = await readCollectionRecords(
    request.db,
    target,
    page,
    rule,
    options,
  );
  if (result === "schema_conflict") return failure("schema_conflict");
  if (result === "unauthorized") return failure("unauthorized");
  if ("issues" in result) return failure("invalid_list_query", result.issues);
  return { status: "ok", value: result };
}

export async function viewCollectionRecord(
  request: CollectionRequestContext,
  collectionName: string,
  id: string,
): Promise<RecordApiResult<CollectionRecord>> {
  const target = await readRecordCollectionWithRule(
    request.db,
    collectionName,
    "view",
    request.session?.collectionName,
  );
  if (!target) return failure(missingCollection(request.session));
  const rule = resolveRecordPolicy(
    request.session,
    target,
    "view",
    request.ruleRequest,
    { id },
  );
  if (rule === "invalid_rule_query") return failure(rule);
  if (!rule) return failure("unauthorized");

  const result = await readCollectionRecord(request.db, target, id, rule);
  if (result === "schema_conflict") return failure("schema_conflict");
  if (result === "unauthorized") return failure("unauthorized");
  if (result === "record_not_found") return failure("record_not_found");
  return { status: "ok", value: result };
}

export async function updateCollectionRecord(
  request: CollectionRequestContext,
  collectionName: string,
  id: string,
  body: unknown,
): Promise<RecordApiResult<CollectionRecord>> {
  const target = await readRecordCollectionWithRule(
    request.db,
    collectionName,
    "update",
    request.session?.collectionName,
  );
  if (!target) return failure(missingCollection(request.session));
  const rule = resolveRecordPolicy(
    request.session,
    target,
    "update",
    request.ruleRequest,
    { id, body },
  );
  if (rule === "invalid_rule_query") return failure(rule);
  if (!rule) return failure("unauthorized");

  let result: UpdateRecordResult;
  if (
    target.name === "__sessions" &&
    typeof body === "object" &&
    body !== null &&
    (Object.hasOwn(body, "collection_name") || Object.hasOwn(body, "record_id"))
  ) {
    return failure("invalid_record", [
      {
        code: "field_not_writable",
        message:
          "collection_name and record_id can be set only when creating a session.",
        field: Object.hasOwn(body, "collection_name")
          ? "collection_name"
          : "record_id",
      },
    ]);
  }
  if (target.kind === "auth") {
    if (
      typeof body === "object" &&
      body !== null &&
      (Object.hasOwn(body, "email") || Object.hasOwn(body, "password")) &&
      !liveAdminPredicate(request.session)
    )
      return failure("unauthorized");
    const input = parseAccountUpdateInput(
      body,
      target.catalogFields,
      target.fields,
    );
    if (input.issues) return failure("invalid_record", input.issues);
    result = await updateAuthAccount(
      request.db,
      target,
      id,
      input.value,
      rule,
      request.passwordPepper,
    );
  } else {
    result = await updateBaseRecord(request.db, target, id, body, rule);
  }
  switch (result.status) {
    case "updated":
      return { status: "ok", value: result.record };
    case "missing":
      return failure("collection_not_found");
    case "record_missing":
      return failure("record_not_found");
    case "invalid":
      return failure("invalid_record", result.issues);
    case "conflict":
      return failure("update_conflict");
    case "unauthorized":
      return failure("unauthorized");
  }
}

export async function deleteCollectionRecord(
  request: CollectionRequestContext,
  collectionName: string,
  id: string,
): Promise<RecordApiResult<CollectionRecord>> {
  const target = await readRecordCollectionWithRule(
    request.db,
    collectionName,
    "delete",
    request.session?.collectionName,
  );
  if (!target) return failure(missingCollection(request.session));
  const rule = resolveRecordPolicy(
    request.session,
    target,
    "delete",
    request.ruleRequest,
    { id },
  );
  if (rule === "invalid_rule_query") return failure(rule);
  if (!rule) return failure("unauthorized");

  const result: DeleteRecordResult = await deleteRecord(
    request.db,
    target,
    id,
    rule,
  );
  switch (result) {
    case "deleted":
      return { status: "deleted" };
    case "missing":
      return failure("collection_not_found");
    case "record_missing":
      return failure("record_not_found");
    case "conflict":
      return failure("schema_conflict");
    case "last_admin":
      return failure("last_admin");
    case "relation_conflict":
      return failure("relation_conflict");
    case "unauthorized":
      return failure("unauthorized");
  }
}
