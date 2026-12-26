import type {
  CompiledRecordRule,
  RecordPolicy,
} from "../authorization/record-rules";
import type { WritableRecordCollection } from "../collections/catalog";
import {
  projectCollectionRecord,
  publicRecordFields,
  type RecordColumns,
} from "../records/projection";
import type { RecordFieldValue, StoredRecordValue } from "../records/values";
import {
  type CreateRecordResult,
  insertCollectionRecord,
  type UpdateRecordResult,
  writeRecordUpdate,
} from "../records/write";
import type { CollectionSchemaDatabase } from "../schema/apply-collection";
import { parseAppliedRecordFields } from "../schema/collection-definition";
import { currentSchemaRevisionSql } from "../schema/revision";
import { createPasswordVerifier } from "./password";
import {
  liveCollectionSessionRowsSql,
  readAuthCollection,
  sessionTokenPattern,
  tokenVerifier,
} from "./sessions";

export interface AccountCredentials {
  email: string;
  password: string;
}

export interface AccountCreateInput {
  credentials: AccountCredentials;
  values: StoredRecordValue[];
}

export interface AccountUpdateInput {
  credentials: { email?: string; password?: string };
  changes: RecordFieldValue[];
}

export async function createAuthAccount(
  db: CollectionSchemaDatabase,
  target: WritableRecordCollection,
  { credentials, values }: AccountCreateInput,
  rule: CompiledRecordRule,
  passwordPepper: string | undefined,
): Promise<CreateRecordResult> {
  if (target.kind !== "auth") return { status: "missing" };
  const verifier = await createPasswordVerifier(
    credentials.password,
    passwordPepper,
  );
  return insertCollectionRecord(db, target, values, rule, [
    ["email", credentials.email],
    ["password_verifier", verifier],
  ]);
}

export async function updateAuthAccount(
  db: CollectionSchemaDatabase,
  target: WritableRecordCollection,
  id: string,
  { credentials, changes }: AccountUpdateInput,
  rule: RecordPolicy,
  passwordPepper: string | undefined,
): Promise<UpdateRecordResult> {
  if (target.kind !== "auth") return { status: "missing" };
  if (credentials.email !== undefined)
    changes.push(["email", credentials.email]);
  if (credentials.password !== undefined) {
    changes.push([
      "password_verifier",
      await createPasswordVerifier(credentials.password, passwordPepper),
    ]);
  }
  return writeRecordUpdate(db, target, id, changes, rule);
}

type AccountRecord = RecordColumns & Record<string, unknown>;

export async function readCollectionIdentity(
  db: CollectionSchemaDatabase,
  name: string,
  token: string | undefined,
): Promise<AccountRecord | "collection_not_found" | "schema_conflict" | null> {
  const collection = await readAuthCollection(db, name);
  if (!collection) return "collection_not_found";
  if (!token || !sessionTokenPattern.test(token)) return null;

  const { name: table, fields, isSystem, revision } = collection;
  const visibleFields = publicRecordFields(
    "auth",
    parseAppliedRecordFields("auth", fields),
  );
  const columns = visibleFields
    .map(({ name }) => `account."${name}"`)
    .join(", ");
  // Reserved SQL alias cannot collide with a declared application field.
  const identity = await db
    .prepare(`
      SELECT ${columns}, ${currentSchemaRevisionSql} AS __revision
      ${liveCollectionSessionRowsSql(table)}
    `)
    .bind(table, tokenVerifier(token), Number(isSystem))
    .first<AccountRecord & { __revision: string }>();
  if (!identity) return null;
  const { __revision: currentRevision, ...record } = identity;
  if (currentRevision !== revision) return "schema_conflict";
  return projectCollectionRecord(visibleFields, record);
}
