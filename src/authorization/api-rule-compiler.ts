import {
  type CollectionDefinition,
  type FieldDefinition,
  isCatalogTableName,
  isPrivateAuthField,
} from "../schema/collection-definition.ts";
import { type FieldType, isFieldScalar } from "../schema/field-values.ts";
import { ApiRuleError, apiRuleLimits } from "./api-rule-lexer.ts";
import {
  parseApiRule,
  type RequestReference,
  type RuleExpression,
} from "./api-rule-parser.ts";
import type { RecordOperation } from "./record-rules";

type Scalar = FieldDefinition["type"] | "null";
type CatalogEntry = Pick<CollectionDefinition, "name" | "kind"> & {
  readonly isSystem: boolean;
  readonly fields: readonly FieldDefinition[];
};
type AuthField = "id" | "collection" | "is_admin";
type Binding =
  | { kind: "literal"; value: string | number | null }
  | { kind: "auth"; field: AuthField }
  | { kind: "caller_field"; field: string; type: FieldType }
  | { kind: "now" }
  | { kind: "request"; reference: RequestReference };
type Dependency =
  | { collection: string }
  | { collection: string; field: string; visible: boolean };

export interface ApiRuleCompileContext {
  operation: RecordOperation;
  collection: string;
  catalog: readonly CatalogEntry[];
}

export interface CompiledApiRule {
  compilerVersion: 1;
  sql: string;
  bindings: readonly Binding[];
  dependencies: readonly Dependency[];
}

const authTypes = {
  id: "text",
  collection: "text",
  is_admin: "boolean",
} as const;
const numeric = (type: Scalar) => type === "integer" || type === "real";
const textual = (type: Scalar) => type === "text" || type === "timestamp";
const identifier = /^[a-z][a-z0-9_]*$/;

export function callerRuleField(
  fields: readonly FieldDefinition[],
  name: string,
) {
  if (!identifier.test(name) || isPrivateAuthField("auth", name)) return;
  return fields.find((field) => field.name === name && !field.hidden);
}

export function callerFieldSlot(index: number): string {
  return `/*caller_field:${index}*/`;
}

function equalityCompatible(a: Scalar, b: Scalar): boolean {
  return a === b || (numeric(a) && numeric(b)) || (textual(a) && textual(b));
}

function timestampOperand(type: Scalar, node: RuleExpression): boolean {
  return (
    type === "timestamp" ||
    (node.kind === "literal" && isFieldScalar("timestamp", node.value))
  );
}

function timestampOrderKey(sql: string): string {
  // Canonical timestamps can have signed six-digit years, which do not sort
  // as text. Sort by an offset, zero-padded year followed by month through ms.
  return `(SELECT printf('%07d', 1000000 + CAST(stamp AS INTEGER)) || substr(stamp, -20)
    FROM (SELECT ${sql} AS stamp)) COLLATE BINARY`;
}

function reject(offset: number, message: string): never {
  throw new ApiRuleError("compile", offset, message);
}

/** The surrounding query supplies rule_record and/or rule_new when used. */
export function compileApiRule(
  source: string,
  context: ApiRuleCompileContext,
): CompiledApiRule {
  const expression = parseApiRule(source);
  const { operation, catalog } = context;
  const selected = catalog.find(({ name }) => name === context.collection);
  if (!selected || !isCatalogTableName(selected.name, selected.isSystem)) {
    reject(0, "Target collection is not in the catalog");
  }
  const target: CatalogEntry = selected;
  const bindings: Binding[] = [];
  const dependencies = new Map<string, Dependency>();

  function bind(binding: Binding, offset: number): string {
    if (bindings.length === apiRuleLimits.bindings)
      reject(offset, "Rule has too many bindings");
    bindings.push(binding);
    return "?";
  }

  function fieldType(
    entry: CatalogEntry,
    field: string,
    visible: boolean,
    offset: number,
  ): Scalar {
    const definition = entry.fields.find(({ name }) => name === field);
    const type =
      field === "id" || definition?.type === "relation"
        ? "text"
        : definition?.type;
    if (
      !type ||
      !identifier.test(field) ||
      isPrivateAuthField(entry.kind, field)
    ) {
      reject(offset, `Unknown or private field '${field}'`);
    }
    if (visible && field !== "id" && definition?.hidden !== false) {
      reject(offset, `Lookup field '${field}' is hidden`);
    }
    const key = `${entry.name}.${field}`;
    const previous = dependencies.get(key);
    dependencies.set(key, {
      collection: entry.name,
      field,
      visible:
        visible || !!(previous && "visible" in previous && previous.visible),
    });
    return type;
  }

  function fieldReference(
    entry: CatalogEntry,
    field: string,
    alias: string,
    visible: boolean,
    offset: number,
  ): SqlExpression {
    return {
      type: fieldType(entry, field, visible, offset),
      sql: `"${alias}"."${field}"`,
    };
  }

  function requestType(reference: RequestReference, offset: number): Scalar {
    if (reference.part === "params") {
      if (
        reference.field !== "collection" &&
        !(
          reference.field === "id" &&
          (operation === "view" ||
            operation === "update" ||
            operation === "delete")
        )
      ) {
        reject(
          offset,
          `Request parameter '${reference.field}' is not available here`,
        );
      }
    }
    if (reference.part !== "body") return "text";
    if (operation !== "create" && operation !== "update")
      reject(offset, "Request body is only available for create and update");
    const { field, isset } = reference;
    const definition = target.fields.find(({ name }) => name === field);
    if (
      !definition ||
      definition.generated ||
      field === "id" ||
      (target.name === "__sessions" &&
        (field === "token_verifier" ||
          field === "created_at" ||
          (operation === "update" &&
            (field === "collection_name" || field === "record_id"))))
    ) {
      reject(offset, `Field '${field}' is not writable`);
    }
    const type = fieldType(target, field, false, offset);
    return isset ? "boolean" : type;
  }

  type SqlExpression = { type: Scalar; sql: string };

  function rowAlias(scope: string) {
    if (scope === "@record" && operation !== "create") return "rule_record";
    if (scope === "@new" && (operation === "create" || operation === "update"))
      return "rule_new";
  }

  function textArgument(node: RuleExpression, lookup?: CatalogEntry): string {
    const { type, sql } = emit(node, lookup);
    if (type !== "text" && type !== "null")
      reject(node.offset, "Expected a text argument");
    return sql;
  }

  function predicate(node: RuleExpression, lookup?: CatalogEntry): string {
    const value = emit(node, lookup);
    if (value.type !== "boolean")
      reject(node.offset, "Expected a boolean expression");
    return value.sql;
  }

  function emit(node: RuleExpression, lookup?: CatalogEntry): SqlExpression {
    switch (node.kind) {
      case "literal": {
        const { value } = node;
        if (value === null)
          return {
            type: "null",
            sql: bind({ kind: "literal", value }, node.offset),
          };
        if (typeof value === "boolean")
          return {
            type: "boolean",
            sql: bind({ kind: "literal", value: Number(value) }, node.offset),
          };
        const type =
          typeof value === "string"
            ? "text"
            : Number.isInteger(value)
              ? "integer"
              : "real";
        return { type, sql: bind({ kind: "literal", value }, node.offset) };
      }
      case "reference": {
        const { scope, field, offset } = node;
        if (scope === "@auth") {
          if (Object.hasOwn(authTypes, field)) {
            const authField = field as AuthField;
            return {
              type: authTypes[authField],
              sql: bind({ kind: "auth", field: authField }, offset),
            };
          }
          let fieldKind: FieldType | undefined;
          for (const account of catalog) {
            if (
              account.kind !== "auth" ||
              account.isSystem ||
              !isCatalogTableName(account.name, false)
            )
              continue;
            const definition = callerRuleField(account.fields, field);
            if (!definition) continue;
            if (fieldKind !== undefined && fieldKind !== definition.type)
              reject(
                offset,
                `Auth field '${field}' has different types; qualify it with an auth collection`,
              );
            fieldKind = definition.type;
            fieldType(account, field, true, offset);
          }
          if (!fieldKind) reject(offset, `Unknown auth field '${field}'`);
          const slot = callerFieldSlot(bindings.length);
          return {
            type: fieldKind === "relation" ? "text" : fieldKind,
            sql:
              bind({ kind: "caller_field", field, type: fieldKind }, offset) +
              slot,
          };
        }
        const alias = rowAlias(scope);
        if (alias) return fieldReference(target, field, alias, false, offset);
        if (lookup && scope === lookup.name) {
          return fieldReference(lookup, field, "rule_lookup", true, offset);
        }
        return reject(offset, `Scope '${scope}' is not available here`);
      }
      case "qualified_reference": {
        const { scope, qualifier, field, offset } = node;
        if (scope === "@auth") {
          const account = catalog.find(({ name }) => name === qualifier);
          if (
            account?.kind !== "auth" ||
            account.isSystem ||
            !isCatalogTableName(account.name, false)
          )
            reject(
              offset,
              "Caller field requires an application auth collection",
            );
          const { type, sql } = fieldReference(
            account,
            field,
            "rule_caller",
            true,
            offset,
          );
          const callerCollection = bind(
            { kind: "auth", field: "collection" },
            offset,
          );
          const expectedCollection = bind(
            { kind: "literal", value: account.name },
            offset,
          );
          const callerId = bind({ kind: "auth", field: "id" }, offset);
          return {
            type,
            sql: `(CASE WHEN ${callerCollection} = ${expectedCollection} THEN
              (SELECT ${sql} FROM "${account.name}" AS "rule_caller" WHERE "rule_caller"."id" = ${callerId})
            END)`,
          };
        }

        const alias = rowAlias(scope);
        if (!alias) reject(offset, `Scope '${scope}' is not available here`);
        const relation = target.fields.find(({ name }) => name === qualifier);
        if (relation?.type !== "relation")
          reject(offset, `Field '${qualifier}' is not a relation`);
        const related = catalog.find(({ name }) => name === relation.target);
        if (
          !related ||
          related.isSystem ||
          !isCatalogTableName(related.name, false)
        )
          reject(offset, "Relation requires an application collection");
        const source = fieldReference(target, qualifier, alias, false, offset);
        const { type, sql } = fieldReference(
          related,
          field,
          "rule_related",
          true,
          offset,
        );
        return {
          type,
          sql: `(SELECT ${sql} FROM "${related.name}" AS "rule_related" WHERE "rule_related"."id" = ${source.sql})`,
        };
      }
      case "request":
        return {
          type: requestType(node.reference, node.offset),
          sql: bind(
            { kind: "request", reference: node.reference },
            node.offset,
          ),
        };
      case "now":
        return { type: "timestamp", sql: bind({ kind: "now" }, node.offset) };
      case "length": {
        const operand = textArgument(node.operand, lookup);
        // SQLite length(TEXT) stops at NUL. Do not authorize using a truncated count.
        return {
          type: "integer",
          sql: `(SELECT CASE WHEN instr(value, char(0)) = 0 THEN length(value) END FROM (SELECT ${operand} AS value))`,
        };
      }
      case "starts_with": {
        const operand = textArgument(node.operand, lookup);
        const prefix = textArgument(node.prefix, lookup);
        return { type: "boolean", sql: `(instr(${operand}, ${prefix}) = 1)` };
      }
      case "changed": {
        const { field, offset } = node;
        if (operation !== "update")
          reject(offset, "'@new.field:changed' is only available for update");
        const { type, sql } = fieldReference(
          target,
          field,
          "rule_record",
          false,
          offset,
        );
        const collation = textual(type) ? " COLLATE BINARY" : "";
        return {
          type: "boolean",
          sql: `(${sql}${collation} IS NOT "rule_new"."${field}")`,
        };
      }
      case "in": {
        const operand = emit(node.operand, lookup);
        if (operand.type === "null")
          reject(node.operand.offset, "Use 'is null' or 'is not null'");
        const choices = node.values.map((value) => {
          if (value.value === null)
            reject(value.offset, "Use 'is null' or 'is not null'");
          const choice = emit(value, lookup);
          if (!equalityCompatible(operand.type, choice.type))
            reject(value.offset, "Incompatible list literal type");
          return choice.sql;
        });
        const collation = textual(operand.type) ? " COLLATE BINARY" : "";
        return {
          type: "boolean",
          sql: `(${operand.sql}${collation} IN (${choices.join(", ")}))`,
        };
      }
      case "not":
        return {
          type: "boolean",
          sql: `(NOT ${predicate(node.operand, lookup)})`,
        };
      case "null_test":
        return {
          type: "boolean",
          sql: `(${emit(node.operand, lookup).sql} IS ${node.negated ? "NOT " : ""}NULL)`,
        };
      case "binary": {
        const { operator, left, right, offset } = node;
        if (operator === "&&" || operator === "||") {
          const sql = `(${predicate(left, lookup)} ${operator === "&&" ? "AND" : "OR"} ${predicate(right, lookup)})`;
          return { type: "boolean", sql };
        }
        const a = emit(left, lookup);
        const b = emit(right, lookup);
        if (a.type === "null" || b.type === "null")
          reject(offset, "Use 'is null' or 'is not null'");
        const equality = operator === "=" || operator === "!=";
        if (!equality && (a.type === "timestamp" || b.type === "timestamp")) {
          if (
            !timestampOperand(a.type, left) ||
            !timestampOperand(b.type, right)
          )
            reject(
              offset,
              "Timestamp ordering requires timestamps or canonical UTC timestamp literals",
            );
          return {
            type: "boolean",
            sql: `(${timestampOrderKey(a.sql)} ${operator} ${timestampOrderKey(b.sql)})`,
          };
        }
        if (
          equality
            ? !equalityCompatible(a.type, b.type)
            : !(numeric(a.type) && numeric(b.type))
        )
          reject(offset, "Incompatible comparison types");
        const collation = textual(a.type) ? " COLLATE BINARY" : "";
        return {
          type: "boolean",
          sql: `(${a.sql}${collation} ${operator} ${b.sql})`,
        };
      }
      case "exists": {
        if (lookup) reject(node.offset, "Nested lookups are not supported");
        const entry = catalog.find(({ name }) => name === node.collection);
        if (
          !entry ||
          entry.isSystem ||
          !isCatalogTableName(entry.name, false)
        ) {
          reject(node.offset, "Lookup requires an application collection");
        }
        dependencies.set(entry.name, { collection: entry.name });
        const where = predicate(node.predicate, entry);
        return {
          type: "boolean",
          sql: `(EXISTS (SELECT 1 FROM "${entry.name}" AS "rule_lookup" WHERE ${where}))`,
        };
      }
      case "empty": {
        if (lookup) reject(node.offset, "Nested lookups are not supported");
        const entry = catalog.find(({ name }) => name === node.collection);
        if (!entry || !isCatalogTableName(entry.name, entry.isSystem)) {
          reject(node.offset, "Empty check requires a registered collection");
        }
        dependencies.set(entry.name, { collection: entry.name });
        return {
          type: "boolean",
          sql: `(NOT EXISTS (SELECT 1 FROM "${entry.name}"))`,
        };
      }
    }
  }

  const sql = predicate(expression);
  return {
    compilerVersion: 1,
    sql,
    bindings,
    dependencies: [...dependencies.values()],
  };
}
