import type { CollectionSchemaDatabase } from "../schema/apply-collection";
import {
  type FieldDefinition,
  isCatalogTableName,
} from "../schema/collection-definition";
import { currentSchemaRevisionSql } from "../schema/revision";
import type { InputIssue } from "../validation";
import type { RecordFieldValue } from "./values";

interface RelationChecks {
  fields: string[];
  guard: string;
  select: string;
  input: [string];
}

export async function prepareRelationChecks(
  db: CollectionSchemaDatabase,
  fields: readonly FieldDefinition[],
  changes: ReadonlyMap<string, RecordFieldValue[1]>,
  revision: string,
): Promise<RelationChecks | "conflict" | null> {
  const references = fields.flatMap((field) => {
    const id = changes.get(field.name);
    return field.type === "relation" && typeof id === "string"
      ? [{ field, id }]
      : [];
  });
  if (references.length === 0) return null;

  const { results } = await db
    .prepare(`
      SELECT name, ${currentSchemaRevisionSql} AS revision
      FROM __collections
      WHERE is_system = 0 AND name IN (SELECT value FROM json_each(?))
    `)
    .bind(
      JSON.stringify([...new Set(references.map(({ field }) => field.target))]),
    )
    .all<{ name: string; revision: string }>();
  if (results.some((target) => target.revision !== revision)) return "conflict";
  const targets = new Set(results.map(({ name }) => name));
  const predicates = references.map(({ field: { target } }, index) => {
    if (!targets.has(target) || !isCatalogTableName(target, false)) return "0";
    return `EXISTS (
      SELECT 1 FROM "${target}" AS relation_target
      WHERE relation_target.id = json_extract((SELECT ids FROM __relation_input), '$[${index}]')
    )`;
  });
  return {
    fields: references.map(({ field }) => field.name),
    guard: `AND (${predicates.join(") AND (")})`,
    select: predicates
      .map((predicate, index) => `(${predicate}) AS relation_${index}`)
      .join(", "),
    // One binding accommodates writes to many relation fields.
    input: [JSON.stringify(references.map(({ id }) => id))],
  };
}

export const relationInputSql = ", __relation_input(ids) AS (VALUES (?))";

export function relationIssues(
  checks: RelationChecks | null,
  result: { results: unknown[] } | undefined,
): InputIssue[] {
  const row = result?.results[0] as Record<string, number> | undefined;
  if (!checks || !row) return [];
  return checks.fields.flatMap((field, index) =>
    row[`relation_${index}`]
      ? []
      : [
          {
            field,
            code: "invalid_reference",
            message: `${field.charAt(0).toUpperCase()}${field.slice(1)} must reference an available record.`,
          },
        ],
  );
}
