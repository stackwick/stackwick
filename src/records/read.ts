import type { RecordPolicy } from "../authorization/record-rules";
import type { WritableRecordCollection } from "../collections/catalog";
import type { CollectionSchemaDatabase } from "../schema/apply-collection";
import { currentSchemaRevisionSql } from "../schema/revision";
import type { RecordPage } from "./pagination";
import {
  projectCollectionRecord,
  publicRecordFields,
  type RecordColumns,
} from "./projection";

type ProjectedRecord = RecordColumns & Record<string, unknown>;
type ReadableRecordCollection = Pick<
  WritableRecordCollection,
  "name" | "kind" | "catalogFields" | "revision"
>;

export interface RecordList {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  items: ProjectedRecord[];
}

function recordSelection(target: ReadableRecordCollection) {
  const { name: table } = target;
  const fields = publicRecordFields(target.kind, target.catalogFields);
  const columns = fields.map(({ name }) => `"${name}"`).join(", ");
  return { table, columns, fields };
}

export async function listCollectionRecords(
  db: CollectionSchemaDatabase,
  target: ReadableRecordCollection,
  { page, perPage, offset }: RecordPage,
  { gate, filter }: RecordPolicy,
): Promise<RecordList | "schema_conflict" | "unauthorized"> {
  const { table, columns, fields } = recordSelection(target);
  const order = target.catalogFields.some(({ name }) => name === "created_at")
    ? "created_at DESC, id ASC"
    : "id ASC";
  const revision = target.revision;
  const [state, count, records] = await db.batch([
    db
      .prepare(
        `SELECT ${currentSchemaRevisionSql} AS revision, (${gate.sql}) AS authorized`,
      )
      .bind(...gate.bindings),
    db
      .prepare(
        `SELECT count(*) AS totalItems FROM "${table}" AS rule_record
         WHERE ${currentSchemaRevisionSql} = ? AND (${gate.sql}) AND (${filter.sql})`,
      )
      .bind(revision, ...gate.bindings, ...filter.bindings),
    db
      .prepare(`
        SELECT ${columns} FROM "${table}" AS rule_record
        WHERE ${currentSchemaRevisionSql} = ? AND (${gate.sql}) AND (${filter.sql})
        ORDER BY ${order}
        LIMIT ? OFFSET ?
      `)
      .bind(revision, ...gate.bindings, ...filter.bindings, perPage, offset),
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
  target: ReadableRecordCollection,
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
