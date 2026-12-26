import type {
  CompiledRecordRule,
  RecordPolicy,
} from "../authorization/record-rules";
import type { WritableRecordCollection } from "../collections/catalog";
import type { CollectionSchemaDatabase } from "../schema/apply-collection";
import {
  type FieldDefinition,
  isPrivateAuthField,
} from "../schema/collection-definition";
import { currentSchemaRevisionSql } from "../schema/revision";
import type { InputIssue } from "../validation";
import {
  projectCollectionRecord,
  publicRecordFields,
  type RecordColumns,
} from "./projection";
import {
  prepareRelationChecks,
  relationInputSql,
  relationIssues,
} from "./relations";
import {
  parseNewRecordValues,
  parseRecordUpdate,
  type RecordFieldValue,
  type StoredRecordValue,
} from "./values";

type BaseRecord = RecordColumns & Record<string, unknown>;
type RecordWriteFailure =
  | { status: "missing" | "unauthorized" | "conflict" }
  | { status: "invalid"; issues: InputIssue[] };
type RecordTargetFailure = "record_missing" | "unauthorized" | "conflict";
type DeleteRecordFailure =
  RecordTargetFailure | "last_admin" | "relation_conflict";
export type CreateRecordResult =
  { status: "created"; record: BaseRecord } | RecordWriteFailure;
export type UpdateRecordResult =
  | { status: "updated"; record: BaseRecord }
  | { status: "record_missing" }
  | RecordWriteFailure;
export type DeleteRecordResult = "deleted" | "missing" | DeleteRecordFailure;

function returningColumns(fields: readonly FieldDefinition[]): string {
  return fields.map(({ name }) => `"${name}"`).join(", ");
}

function isUniqueConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes("UNIQUE constraint failed:")
  );
}

export async function createBaseRecord(
  db: CollectionSchemaDatabase,
  target: WritableRecordCollection,
  input: unknown,
  rule: CompiledRecordRule,
): Promise<CreateRecordResult> {
  if (target.kind !== "base") return { status: "missing" };
  const values = parseNewRecordValues(target.fields, input);
  if (values.issues) return { status: "invalid", issues: values.issues };
  return insertCollectionRecord(db, target, values.value, rule);
}

export async function insertCollectionRecord(
  db: CollectionSchemaDatabase,
  target: WritableRecordCollection,
  values: readonly StoredRecordValue[],
  rule: CompiledRecordRule,
  identity: readonly [
    column: "email" | "password_verifier",
    value: string,
  ][] = [],
): Promise<CreateRecordResult> {
  const { name: table, fields, catalogFields, revision } = target;
  const visible = publicRecordFields(target.kind, catalogFields);
  const generated = catalogFields.filter(({ generated }) => generated);
  const columns = [
    "id",
    ...generated.map(({ name }) => name),
    ...fields.map(({ name }) => name),
    ...identity.map(([name]) => name),
  ];
  const now = new Date().toISOString();
  const stored = [
    crypto.randomUUID(),
    ...generated.map(() => now),
    ...values,
    ...identity.map(([, value]) => value),
  ];
  // One JSON binding leaves room for the rule, session, and revision checks on wide tables.
  const quotedColumns = columns.map((name) => `"${name}"`).join(", ");
  const projectedValues = columns.map(
    (name, index) => `json_extract(input_json, '$[${index}]') AS "${name}"`,
  );
  const checks = await prepareRelationChecks(
    db,
    fields,
    new Map(fields.map(({ name }, index) => [name, values[index]])),
    revision,
  );
  if (checks === "conflict") return { status: "conflict" };
  const input = `WITH __record_input(input_json) AS (VALUES (?))${checks ? relationInputSql : ""}`;
  const scope = `FROM (
    SELECT ${projectedValues.join(", ")} FROM __record_input
  ) AS rule_new WHERE ${currentSchemaRevisionSql} = ? AND (${rule.sql})`;
  const bindings = [
    JSON.stringify(stored),
    ...(checks?.input ?? []),
    revision,
    ...rule.bindings,
  ];

  try {
    // Diagnose a rejected link in the same transaction, and only when the
    // candidate passes the source collection's write rule.
    const [insert, state, diagnostics] = await db.batch([
      db
        .prepare(`
        ${input}
        INSERT INTO "${table}" (${quotedColumns})
        SELECT ${quotedColumns} ${scope} ${checks?.guard ?? ""}
        RETURNING ${returningColumns(visible)}
      `)
        .bind(...bindings),
      db.prepare(`SELECT ${currentSchemaRevisionSql} AS revision`),
      ...(checks
        ? [
            db
              .prepare(`${input} SELECT ${checks.select} ${scope}`)
              .bind(...bindings),
          ]
        : []),
    ]);
    const [row] = insert.results as BaseRecord[];
    if (row)
      return {
        status: "created",
        record: projectCollectionRecord(visible, row),
      };
    const [current] = state.results as { revision: string }[];
    if (!current) throw new Error("Record create state is unavailable");
    if (current.revision !== revision) return { status: "conflict" };
    const issues = relationIssues(checks, diagnostics);
    return issues.length
      ? { status: "invalid", issues }
      : { status: "unauthorized" };
  } catch (error) {
    if (isUniqueConflict(error)) return { status: "conflict" };
    throw error;
  }
}

export async function updateBaseRecord(
  db: CollectionSchemaDatabase,
  target: WritableRecordCollection,
  id: string,
  input: unknown,
  rule: RecordPolicy,
): Promise<UpdateRecordResult> {
  if (target.kind !== "base") return { status: "missing" };
  const changes = parseRecordUpdate(target.fields, input);
  if (changes.issues) return { status: "invalid", issues: changes.issues };
  return writeRecordUpdate(db, target, id, changes.value, rule);
}

export async function writeRecordUpdate(
  db: CollectionSchemaDatabase,
  target: WritableRecordCollection,
  id: string,
  changes: readonly RecordFieldValue[],
  { gate, filter }: RecordPolicy,
): Promise<UpdateRecordResult> {
  if (changes.length === 0)
    return {
      status: "invalid",
      issues: [
        {
          code: "empty_update",
          message: "Send at least one writable field.",
        },
      ],
    };

  const { name: table, catalogFields, revision } = target;
  const visible = publicRecordFields(target.kind, catalogFields);
  const now = new Date().toISOString();
  const updates: RecordFieldValue[] = [
    ...changes,
    ...catalogFields.flatMap(({ name, generated }): RecordFieldValue[] =>
      generated === "onCreateAndUpdate" ? [[name, now]] : [],
    ),
  ];
  const values = updates.map(([, value]) => value);
  const patchValues = new Map(
    updates.map(([name], index) => [
      name,
      `json_extract(__rule_patch.input_json, '$[${index}]')`,
    ]),
  );
  const assignments = [...patchValues].map(
    ([name, value]) => `"${name}" = ${value}`,
  );
  // The candidate and SET expressions use the same patch values. Explicit
  // nulls stay null; only omitted fields fall back to the stored row.
  const candidate = catalogFields
    .filter(({ name }) => !isPrivateAuthField(target.kind, name))
    .map(({ name }) => {
      const value = patchValues.get(name) ?? `rule_record."${name}"`;
      return `${value} AS "${name}"`;
    });
  const checks = await prepareRelationChecks(
    db,
    target.fields,
    new Map(changes),
    revision,
  );
  if (checks === "conflict") return { status: "conflict" };
  const input = `WITH __rule_patch(input_json) AS (VALUES (?))${checks ? relationInputSql : ""}`;
  const where = `WHERE rule_record.id = ? AND ${currentSchemaRevisionSql} = ?
    AND (${gate.sql})
    AND EXISTS (SELECT 1 FROM (SELECT ${candidate.join(", ")}) AS rule_new
      WHERE ${filter.sql})`;
  const bindings = [
    JSON.stringify(values),
    ...(checks?.input ?? []),
    id,
    revision,
    ...gate.bindings,
    ...filter.bindings,
  ];

  try {
    // A rule-hidden source row must still look missing, even with a bad link.
    const [write, state, diagnostics] = await db.batch([
      db
        .prepare(`
          ${input}
          UPDATE "${table}" AS rule_record
          SET ${assignments.join(", ")}
          FROM __rule_patch
          ${where} ${checks?.guard ?? ""}
          RETURNING ${returningColumns(visible)}
        `)
        .bind(...bindings),
      db
        .prepare(
          `SELECT ${currentSchemaRevisionSql} AS revision, (${gate.sql}) AS authorized`,
        )
        .bind(...gate.bindings),
      ...(checks
        ? [
            db
              .prepare(`${input} SELECT ${checks.select}
        FROM "${table}" AS rule_record CROSS JOIN __rule_patch ${where}`)
              .bind(...bindings),
          ]
        : []),
    ]);
    const [row] = write.results as BaseRecord[];
    if (row)
      return {
        status: "updated",
        record: projectCollectionRecord(visible, row),
      };
    const [current] = state.results as {
      revision: string;
      authorized: number;
    }[];
    if (!current) throw new Error("Record write state is unavailable");
    if (!current.authorized) return { status: "unauthorized" };
    if (current.revision !== revision) return { status: "conflict" };
    const issues = relationIssues(checks, diagnostics);
    return issues.length
      ? { status: "invalid", issues }
      : { status: "record_missing" };
  } catch (error) {
    if (isUniqueConflict(error)) return { status: "conflict" };
    throw error;
  }
}

export async function deleteCollectionRecord(
  db: CollectionSchemaDatabase,
  target: WritableRecordCollection,
  id: string,
  { gate, filter }: RecordPolicy,
): Promise<DeleteRecordResult> {
  const { name: table, revision } = target;
  const protectLastAdmin = target.isSystem && target.name === "__admins";
  // Keep the emptiness check inside the delete so two admins cannot race.
  const adminGuard = protectLastAdmin
    ? `AND (SELECT count(*) FROM "__admins") > 1`
    : "";
  const stateSql = protectLastAdmin
    ? `SELECT ${currentSchemaRevisionSql} AS revision, (${gate.sql}) AS authorized,
        (SELECT count(*) FROM "__admins") AS admins,
        EXISTS (SELECT 1 FROM "__admins" WHERE id = ?) AS present`
    : `SELECT ${currentSchemaRevisionSql} AS revision, (${gate.sql}) AS authorized`;
  const stateBindings = protectLastAdmin
    ? [...gate.bindings, id]
    : gate.bindings;
  const deletion = await db
    .batch([
      db
        .prepare(`
        DELETE FROM "${table}" AS rule_record
        WHERE rule_record.id = ? AND ${currentSchemaRevisionSql} = ?
          AND (${gate.sql}) AND (${filter.sql}) ${adminGuard}
        RETURNING id
      `)
        .bind(id, revision, ...gate.bindings, ...filter.bindings),
      db.prepare(stateSql).bind(...stateBindings),
    ])
    .catch((error: unknown) => {
      if (
        error instanceof Error &&
        error.message.includes("FOREIGN KEY constraint failed")
      )
        return "relation_conflict" as const;
      throw error;
    });
  if (deletion === "relation_conflict") return deletion;
  const [write, state] = deletion;
  const [row] = write.results as { id: string }[];
  if (row) return "deleted";

  const [current] = state.results as {
    revision: string;
    authorized: number;
    admins?: number;
    present?: number;
  }[];
  if (!current) throw new Error("Record delete state is unavailable");
  if (!current.authorized) return "unauthorized";
  if (current.revision !== revision) return "conflict";
  if (protectLastAdmin && current.present && (current.admins ?? 0) <= 1)
    return "last_admin";
  return "record_missing";
}
