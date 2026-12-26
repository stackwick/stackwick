import {
  type EditableRuleOperation,
  editableRuleColumns,
  type RuleSources,
} from "../authorization/rule-storage";
import type { CollectionSchemaDatabase } from "../schema/apply-collection";
import {
  type FieldDefinition,
  isCatalogTableName,
  isPrivateAuthField,
  normalizeLegacyTimestamp,
  parseAppliedRecordFields,
} from "../schema/collection-definition";
import { currentSchemaRevisionSql } from "../schema/revision";

function isSessionSecret(collection: string, field: string) {
  return collection === "__sessions" && field === "token_verifier";
}

export interface CatalogCollection {
  name: string;
  kind: "base" | "auth";
  isSystem: boolean;
  fields: Record<string, unknown>[];
  indexes: Record<string, unknown>[];
  rules?: RuleSources;
}

export interface WritableRecordCollection {
  name: string;
  kind: "base" | "auth";
  isSystem: boolean;
  fields: FieldDefinition[];
  catalogFields: FieldDefinition[];
  revision: string;
}

type CatalogRow = { revision: string } & (
  | { name: null }
  | {
      name: string;
      kind: CatalogCollection["kind"];
      is_system: number;
      fields: string;
      indexes: string;
      list_source: string | null;
      view_source: string | null;
      create_source: string | null;
      update_source: string | null;
      delete_source: string | null;
    }
);

export async function readCollectionCatalog(
  db: Pick<CollectionSchemaDatabase, "prepare">,
  name?: string,
): Promise<{ revision: string; collections: CatalogCollection[] }> {
  // Keep the revision and its definitions in the same database read.
  const { results } = await db
    .prepare(`
      SELECT state.revision, collection.name, collection.kind,
        collection.is_system, collection.fields, collection.indexes,
        json_extract(collection.list_rule, '$.source') AS list_source,
        json_extract(collection.view_rule, '$.source') AS view_source,
        json_extract(collection.create_rule, '$.source') AS create_source,
        json_extract(collection.update_rule, '$.source') AS update_source,
        json_extract(collection.delete_rule, '$.source') AS delete_source
      FROM (SELECT ${currentSchemaRevisionSql} AS revision) AS state
      LEFT JOIN __collections AS collection ON (? IS NULL OR collection.name = ?)
      ORDER BY collection.name
    `)
    .bind(name ?? null, name ?? null)
    .all<CatalogRow>();
  const [state] = results;
  if (!state) throw new Error("Catalog revision is unavailable");

  const collections: CatalogCollection[] = [];
  for (const row of results) {
    if (row.name === null) continue;
    const rules: RuleSources = {};
    if (typeof row.list_source === "string") rules.list = row.list_source;
    if (typeof row.view_source === "string") rules.view = row.view_source;
    if (typeof row.create_source === "string") rules.create = row.create_source;
    if (typeof row.update_source === "string") rules.update = row.update_source;
    if (typeof row.delete_source === "string") rules.delete = row.delete_source;
    collections.push({
      name: row.name,
      kind: row.kind,
      isSystem: row.is_system === 1,
      fields: (JSON.parse(row.fields) as Record<string, unknown>[]).map(
        normalizeLegacyTimestamp,
      ),
      indexes: JSON.parse(row.indexes),
      ...(Object.keys(rules).length > 0 && { rules }),
    });
  }
  return { revision: state.revision, collections };
}

export async function readRecordCollectionWithRule(
  db: Pick<CollectionSchemaDatabase, "prepare">,
  name: string,
  operation: EditableRuleOperation,
  callerCollection: string | null = null,
): Promise<
  | (WritableRecordCollection & {
      rule: string | null;
      callerFields: string | null;
    })
  | null
> {
  const row = await db
    .prepare(`
    SELECT target.name, target.kind, target.is_system, target.fields,
      target.${editableRuleColumns[operation]} AS rule, caller.fields AS caller_fields,
      ${currentSchemaRevisionSql} AS revision
    FROM __collections AS target
    LEFT JOIN __collections AS caller ON caller.name = ? AND caller.kind = 'auth' AND caller.is_system = 0
    WHERE target.name = ?
  `)
    .bind(callerCollection, name)
    .first<{
      name: string;
      kind: CatalogCollection["kind"];
      is_system: number;
      fields: string;
      rule: string | null;
      caller_fields: string | null;
      revision: string;
    }>();
  if (!row) return null;
  const isSystem = row.is_system === 1;
  if (!isCatalogTableName(row.name, isSystem))
    throw new Error("Invalid applied collection name");
  const catalogFields = parseAppliedRecordFields(
    row.kind,
    JSON.parse(row.fields),
  );
  return {
    name: row.name,
    kind: row.kind,
    isSystem,
    fields: catalogFields.filter(
      ({ name, generated }) =>
        name !== "id" &&
        !generated &&
        !isPrivateAuthField(row.kind, name) &&
        !isSessionSecret(row.name, name) &&
        (row.name !== "__sessions" ||
          name === "expires_at" ||
          name === "revoked_at"),
    ),
    catalogFields,
    revision: row.revision,
    rule: row.rule,
    callerFields: row.caller_fields,
  };
}
