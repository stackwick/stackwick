import type { RecordPolicy } from "../authorization/record-rules";
import type { WritableRecordCollection } from "../collections/catalog";
import type { CollectionSchemaDatabase } from "../schema/apply-collection";
import { currentSchemaRevisionSql } from "../schema/revision";
import type { InputIssue } from "../validation";
import { type RecordListOptions, selectRecordList } from "./list-options";
import type { RecordPage } from "./pagination";
import {
  projectCollectionRecord,
  publicRecordFields,
  type RecordColumns,
} from "./projection";

type ProjectedRecord = RecordColumns & Record<string, unknown>;

export interface RecordList {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  items: ProjectedRecord[];
}

function recordSelection(target: WritableRecordCollection) {
  const { name: table } = target;
  const fields = publicRecordFields(target.kind, target.catalogFields);
  const columns = fields.map(({ name }) => `"${name}"`).join(", ");
  return { table, columns, fields };
}

export async function listCollectionRecords(
  db: CollectionSchemaDatabase,
  target: WritableRecordCollection,
  { page, perPage, offset }: RecordPage,
  { gate, filter }: RecordPolicy,
  options: RecordListOptions,
): Promise<
  RecordList | { issues: InputIssue[] } | "schema_conflict" | "unauthorized"
> {
  const { table, columns, fields } = recordSelection(target);
  const selection = selectRecordList(fields, options);
  if (selection.issues) return { issues: selection.issues };
  const defaultOrder = target.catalogFields.some(
    ({ name }) => name === "created_at",
  )
    ? "created_at DESC, id ASC"
    : "id ASC";
  const revision = target.revision;
  const where = `WHERE ${currentSchemaRevisionSql} = ? AND (${gate.sql}) AND (${filter.sql}) AND (${selection.value.predicate})`;
  const bindings = [
    revision,
    ...gate.bindings,
    ...filter.bindings,
    ...selection.value.bindings,
  ];
  const [state, count, records] = await db.batch([
    db
      .prepare(
        `SELECT ${currentSchemaRevisionSql} AS revision, (${gate.sql}) AS authorized`,
      )
      .bind(...gate.bindings),
    db
      .prepare(
        `SELECT count(*) AS totalItems FROM "${table}" AS rule_record ${where}`,
      )
      .bind(...bindings),
    db
      .prepare(`
        SELECT ${columns} FROM "${table}" AS rule_record
        ${where}
        ORDER BY ${selection.value.order ?? defaultOrder}
        LIMIT ? OFFSET ?
      `)
      .bind(...bindings, perPage, offset),
  ]);
  const current = state.results[0] as
    | { revision: string; authorized: number }
    | undefined;
  if (!current) throw new Error("Catalog revision is unavailable");
  if (!current.authorized) return "unauthorized";
  if (current.revision !== revision) return "schema_conflict";

  const totals = count.results[0] as { totalItems: number } | undefined;
  if (!totals) throw new Error("Record count is unavailable");
  const { totalItems } = totals;
  const items = (records.results as ProjectedRecord[]).map((row) =>
    projectCollectionRecord(fields, row),
  );
  return {
    page,
    perPage,
    totalItems,
    totalPages: Math.ceil(totalItems / perPage),
    items,
  };
}

export async function viewCollectionRecord(
  db: CollectionSchemaDatabase,
  target: WritableRecordCollection,
  id: string,
  { gate, filter }: RecordPolicy,
): Promise<
  ProjectedRecord | "record_not_found" | "schema_conflict" | "unauthorized"
> {
  const { table, columns, fields } = recordSelection(target);
  const revision = target.revision;
  const [state, records] = await db.batch([
    db
      .prepare(
        `SELECT ${currentSchemaRevisionSql} AS revision, (${gate.sql}) AS authorized`,
      )
      .bind(...gate.bindings),
    db
      .prepare(`
        SELECT ${columns} FROM "${table}" AS rule_record
        WHERE id = ? AND ${currentSchemaRevisionSql} = ? AND (${gate.sql}) AND (${filter.sql})
      `)
      .bind(id, revision, ...gate.bindings, ...filter.bindings),
  ]);
  // Check visibility at the same database snapshot as the record lookup.
  const current = state.results[0] as
    | { revision: string; authorized: number }
    | undefined;
  if (!current) throw new Error("Catalog revision is unavailable");
  if (!current.authorized) return "unauthorized";
  if (current.revision !== revision) return "schema_conflict";

  const [record] = records.results as ProjectedRecord[];
  return record ? projectCollectionRecord(fields, record) : "record_not_found";
}
