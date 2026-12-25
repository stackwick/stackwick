import {
  editableRuleOperations,
  type RuleEdits,
} from "../authorization/rule-storage.ts";
import type { InputIssue } from "../validation.ts";
import {
  acceptsFieldValue,
  type FieldChecks,
  type FieldType,
  type FieldValue,
  fieldCheckKeys,
  isFieldScalar,
} from "./field-values.ts";

type ReportIssue = (issue: InputIssue) => void;

const scalarTypes = {
  text: "TEXT",
  integer: "INTEGER",
  real: "REAL",
  boolean: "INTEGER",
  timestamp: "TEXT",
  relation: "TEXT",
} as const;

const relationDeleteActions = {
  restrict: "RESTRICT",
  setNull: "SET NULL",
  cascade: "CASCADE",
} as const;

interface FieldAttributes {
  name: string;
  required: boolean;
  hidden: boolean;
  default?: FieldValue;
  checks?: FieldChecks;
  description?: string;
  generated?: "onCreate" | "onCreateAndUpdate";
}

export type FieldDefinition = FieldAttributes &
  (
    | { type: Exclude<FieldType, "relation">; target?: never; onDelete?: never }
    | {
        type: "relation";
        target: string;
        onDelete?: "setNull" | "cascade";
      }
  );

interface IndexDefinition {
  name: string;
  fields: string[];
  unique: boolean;
}

export interface CollectionDefinition {
  name: string;
  kind: "base" | "auth";
  fields: FieldDefinition[];
  indexes: IndexDefinition[];
}

export interface CollectionSchema
  extends SchemaApplyIdentity,
    CollectionDefinition {}

export interface CollectionUpdate {
  schema: CollectionSchema;
  explicitVisibility: ReadonlySet<string>;
  rules: RuleEdits;
}

const reservedAuthFields = new Set(["email", "password", "password_verifier"]);
const builtInFieldDefinitions: readonly FieldDefinition[] = [
  { name: "id", type: "text", required: true, hidden: false },
  {
    name: "created_at",
    type: "timestamp",
    required: true,
    hidden: false,
    generated: "onCreate",
  },
  {
    name: "updated_at",
    type: "timestamp",
    required: true,
    hidden: false,
    generated: "onCreateAndUpdate",
  },
];
const authManagedFieldDefinitions: readonly FieldDefinition[] = [
  { name: "email", type: "text", required: true, hidden: true },
  {
    name: "password_verifier",
    type: "text",
    required: true,
    hidden: true,
  },
  {
    name: "password",
    type: "text",
    required: true,
    hidden: true,
    checks: { minLength: 8, maxLength: 256 },
  },
];

export function defaultCollectionFields(
  kind: CollectionDefinition["kind"],
): FieldDefinition[] {
  return [
    ...builtInFieldDefinitions,
    ...(kind === "auth" ? authManagedFieldDefinitions : []),
  ];
}

function protectedCollectionFields(kind: CollectionDefinition["kind"]) {
  return defaultCollectionFields(kind).filter(({ generated }) => !generated);
}

export function hasOnlyKeys(
  input: unknown,
  keys: readonly string[],
): input is Record<string, unknown> {
  return (
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    Object.keys(input).every((key) => keys.includes(key))
  );
}

export interface SchemaApplyIdentity {
  id: string;
  parentRevision: string;
}

export function parseSchemaApplyIdentity(
  { id, parentRevision }: Record<string, unknown>,
  report?: ReportIssue,
): SchemaApplyIdentity | null {
  const validId =
    typeof id === "string" && id !== "root" && /^[A-Za-z0-9_-]+$/.test(id);
  const validRevision =
    typeof parentRevision === "string" &&
    /^[A-Za-z0-9_-]+$/.test(parentRevision);
  if (!validId) {
    report?.({
      field: "id",
      code: "invalid_apply_id",
      message:
        "Use a new apply ID containing only letters, digits, underscores, and hyphens; root is reserved.",
    });
  }
  if (!validRevision) {
    report?.({
      field: "parentRevision",
      code: "invalid_revision",
      message: "Use the revision from the current collection catalog.",
    });
  }
  return validId && validRevision ? { id, parentRevision } : null;
}

function isSchemaName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-z][a-z0-9_]*$/.test(value) &&
    !value.startsWith("sqlite_") &&
    value !== "d1_migrations"
  );
}

export function isCatalogTableName(name: string, isSystem: boolean): boolean {
  // Bootstrap owns the system namespace.
  return isSystem ? /^__[a-z][a-z0-9_]*$/.test(name) : isSchemaName(name);
}

function parseFieldChecks(type: FieldType, input: unknown): FieldChecks | null {
  if (!hasOnlyKeys(input, fieldCheckKeys[type])) return null;
  const { oneOf, min, max, minLength, maxLength } = input;
  const checks: FieldChecks = {};
  if (oneOf !== undefined) {
    if (
      !Array.isArray(oneOf) ||
      oneOf.length === 0 ||
      new Set(oneOf).size !== oneOf.length ||
      !oneOf.every((value) => isFieldScalar(type, value))
    ) {
      return null;
    }
    checks.oneOf = oneOf;
  }
  for (const [name, value] of [
    ["min", min],
    ["max", max],
  ] as const) {
    if (value === undefined) continue;
    if (typeof value !== "number" || !isFieldScalar(type, value)) return null;
    checks[name] = value;
  }
  for (const [name, value] of [
    ["minLength", minLength],
    ["maxLength", maxLength],
  ] as const) {
    if (value === undefined) continue;
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      return null;
    }
    checks[name] = value;
  }
  if (
    (checks.min ?? -Infinity) > (checks.max ?? Infinity) ||
    (checks.minLength ?? 0) > (checks.maxLength ?? Infinity)
  ) {
    return null;
  }
  return checks;
}

export function normalizeLegacyTimestamp(field: Record<string, unknown>) {
  return field.type === "text" &&
    (field.generated === "onCreate" || field.generated === "onCreateAndUpdate")
    ? { ...field, type: "timestamp" }
    : field;
}

function parseField(
  input: unknown,
  legacyTimestamps: boolean,
): FieldDefinition | null {
  if (
    !hasOnlyKeys(input, [
      "name",
      "type",
      "required",
      "hidden",
      "default",
      "checks",
      "description",
      "generated",
      "target",
      "onDelete",
    ])
  )
    return null;
  const {
    name,
    type,
    required = false,
    hidden = false,
    description,
    generated,
    target,
    onDelete = "restrict",
  } = legacyTimestamps ? normalizeLegacyTimestamp(input) : input;
  if (
    !isSchemaName(name) ||
    name === "rowid" ||
    name === "oid" ||
    typeof type !== "string" ||
    !Object.hasOwn(scalarTypes, type) ||
    typeof required !== "boolean" ||
    typeof hidden !== "boolean" ||
    (description !== undefined && typeof description !== "string") ||
    (generated !== undefined &&
      (type !== "timestamp" ||
        (generated !== "onCreate" && generated !== "onCreateAndUpdate") ||
        Object.hasOwn(input, "default") ||
        Object.hasOwn(input, "checks")))
  ) {
    return null;
  }
  if (type === "relation") {
    if (
      !isSchemaName(target) ||
      (onDelete !== "restrict" &&
        onDelete !== "setNull" &&
        onDelete !== "cascade") ||
      (required && onDelete === "setNull") ||
      Object.hasOwn(input, "default") ||
      Object.hasOwn(input, "checks") ||
      generated !== undefined
    )
      return null;
    return {
      name,
      type,
      required,
      hidden,
      target,
      // Keep legacy definitions equivalent to an explicit restrict policy.
      ...(onDelete !== "restrict" && { onDelete }),
      ...(description !== undefined && { description }),
    };
  }
  if (Object.hasOwn(input, "target") || Object.hasOwn(input, "onDelete"))
    return null;
  const field: FieldDefinition = {
    name,
    type: type as Exclude<FieldType, "relation">,
    required,
    hidden,
  };
  if (input.checks !== undefined) {
    const checks = parseFieldChecks(field.type, input.checks);
    if (!checks) return null;
    if (Object.keys(checks).length) field.checks = checks;
  }
  if (Object.hasOwn(input, "default")) {
    if (!acceptsFieldValue(field, input.default)) return null;
    field.default = input.default;
  }
  if (description !== undefined) field.description = description;
  if (generated !== undefined) field.generated = generated;
  return field;
}

interface FieldParseOptions {
  exactFields?: boolean;
  legacyTimestamps?: boolean;
  report?: ReportIssue;
}

function parseCatalogFields(
  kind: CollectionDefinition["kind"],
  fields: readonly unknown[],
  { exactFields = false, legacyTimestamps = false, report }: FieldParseOptions,
): FieldDefinition[] | null {
  const protectedFields = protectedCollectionFields(kind);
  const defaults = exactFields
    ? protectedFields
    : defaultCollectionFields(kind);
  const defaultsByName = new Map(defaults.map((field) => [field.name, field]));
  const parsed = new Map<string, FieldDefinition>();
  const seen = new Set<string>();
  let invalid = false;

  for (const [index, definition] of fields.entries()) {
    const fieldPath = `fields.${index}`;
    const name =
      typeof definition === "object" &&
      definition !== null &&
      "name" in definition
        ? definition.name
        : undefined;
    const field = parseField(definition, legacyTimestamps);
    const duplicate = typeof name === "string" && seen.has(name);
    if (typeof name === "string") seen.add(name);
    if (!field) {
      report?.({
        field: fieldPath,
        code: "invalid_field",
        message:
          "Check the field name, type, and attributes. Any default must satisfy the field checks.",
      });
      invalid = true;
      continue;
    }
    if (duplicate) {
      report?.({
        field: fieldPath,
        code: "duplicate_field",
        message: "Use a distinct name for each field.",
      });
      invalid = true;
      continue;
    }
    const preset = defaultsByName.get(field.name);
    if (preset) {
      const password = isPasswordInputField(kind, field.name);
      if (
        field.type !== preset.type ||
        field.required !== preset.required ||
        field.default !== undefined ||
        (field.checks !== undefined &&
          !password &&
          !(kind === "auth" && field.name === "email")) ||
        (field.generated !== undefined && field.generated !== preset.generated)
      ) {
        report?.({
          field: fieldPath,
          code: "protected_field",
          message:
            "Keep the managed field's required type and storage attributes.",
        });
        invalid = true;
        continue;
      }
      if (!Object.hasOwn(definition as object, "hidden"))
        field.hidden = preset.hidden;
      if (preset.generated !== undefined) field.generated = preset.generated;
      if (password) {
        if (!exactFields && field.checks === undefined)
          field.checks = preset.checks;
        const { minLength, maxLength, oneOf } = field.checks ?? {};
        if (
          !field.hidden ||
          minLength === undefined ||
          minLength < 1 ||
          maxLength === undefined ||
          oneOf !== undefined
        ) {
          report?.({
            field: fieldPath,
            code: "invalid_password_policy",
            message:
              "Keep the password field hidden and specify a positive minimum and a maximum length.",
          });
          invalid = true;
          continue;
        }
      }
    } else if (isPrivateAuthField(kind, field.name)) {
      report?.({
        field: fieldPath,
        code: "reserved_field",
        message: "This name is reserved for auth credentials.",
      });
      invalid = true;
      continue;
    }
    parsed.set(field.name, field);
  }

  if (exactFields) {
    for (const { name } of protectedFields) {
      if (seen.has(name)) continue;
      report?.({
        field: "fields",
        code: "missing_protected_field",
        message: `Include the protected ${name} field.`,
      });
      invalid = true;
    }
    return invalid ? null : [...parsed.values()];
  }
  return invalid
    ? null
    : [
        ...defaults.map((field) => parsed.get(field.name) ?? { ...field }),
        ...[...parsed.values()].filter(({ name }) => !defaultsByName.has(name)),
      ];
}

export function parseAppliedRecordFields(
  kind: CollectionDefinition["kind"],
  fields: readonly unknown[],
): FieldDefinition[] {
  const parsedFields = parseCatalogFields(kind, fields, {
    exactFields: true,
    legacyTimestamps: true,
  });
  if (!parsedFields) throw new Error("Invalid applied record field");
  return parsedFields;
}

export function isPrivateAuthField(
  kind: CollectionDefinition["kind"],
  name: string,
) {
  return kind === "auth" && reservedAuthFields.has(name);
}

function isPasswordInputField(
  kind: CollectionDefinition["kind"],
  name: string,
) {
  return kind === "auth" && name === "password";
}

function parseIndex(
  input: unknown,
  fieldNames: ReadonlySet<string> | undefined,
): IndexDefinition | null {
  if (!hasOnlyKeys(input, ["name", "fields", "unique"])) return null;
  const { name, fields, unique = false } = input;
  if (
    !isSchemaName(name) ||
    !Array.isArray(fields) ||
    fields.length === 0 ||
    !fields.every(
      (field): field is string =>
        typeof field === "string" && (!fieldNames || fieldNames.has(field)),
    ) ||
    new Set(fields).size !== fields.length ||
    typeof unique !== "boolean"
  ) {
    return null;
  }
  return { name, fields, unique };
}

export function parseCollectionCreate(
  input: unknown,
  report?: ReportIssue,
): CollectionSchema | null {
  if (
    !hasOnlyKeys(input, [
      "id",
      "parentRevision",
      "name",
      "kind",
      "fields",
      "indexes",
    ])
  ) {
    report?.({
      code: "invalid_object",
      message: "Send only id, parentRevision, name, kind, fields, and indexes.",
    });
    return null;
  }
  const identity = parseSchemaApplyIdentity(input, report);
  const { id: _id, parentRevision: _parent, ...definition } = input;
  const collection = parseCollectionDefinition(definition, { report });
  return identity && collection ? { ...identity, ...collection } : null;
}

export function parseCollectionDefinition(
  input: unknown,
  options: FieldParseOptions = {},
): CollectionDefinition | null {
  const { report } = options;
  if (!hasOnlyKeys(input, ["name", "kind", "fields", "indexes"])) {
    report?.({
      code: "invalid_object",
      message:
        "Send a collection definition with name, kind, fields, and indexes.",
    });
    return null;
  }
  const { name, kind, fields = [], indexes = [] } = input;
  const validName = isSchemaName(name);
  const validKind = kind === "base" || kind === "auth";
  if (!validName) {
    report?.({
      field: "name",
      code: "invalid_name",
      message:
        "Use a non-reserved name starting with a lowercase letter and containing only lowercase letters, digits, and underscores.",
    });
  }
  if (!validKind) {
    report?.({
      field: "kind",
      code: "invalid_kind",
      message: 'Choose "base" or "auth".',
    });
  }
  for (const [key, definitions] of [
    ["fields", fields],
    ["indexes", indexes],
  ] as const) {
    if (!Array.isArray(definitions)) {
      report?.({
        field: key,
        code: "invalid_array",
        message: `${key} must be an array of definitions.`,
      });
    }
  }

  const parsedFields =
    validKind && Array.isArray(fields)
      ? parseCatalogFields(kind, fields, options)
      : null;
  // Without a valid field list, check index syntax without reporting missing columns.
  const fieldNames = parsedFields
    ? new Set(parsedFields.map(({ name }) => name))
    : undefined;
  if (kind === "auth") fieldNames?.delete("password");

  const objectNames = new Set(validName ? [name] : []);
  const parsedIndexes: IndexDefinition[] = [];
  let invalidIndex = !Array.isArray(indexes);
  for (const [position, definition] of (Array.isArray(indexes)
    ? indexes
    : []
  ).entries()) {
    const index = parseIndex(definition, fieldNames);
    if (!index || objectNames.has(index.name)) {
      report?.({
        field: `indexes.${position}`,
        code: "invalid_index",
        message:
          "Use a distinct index name and reference at least one existing, indexable field, without duplicates.",
      });
      invalidIndex = true;
      continue;
    }
    objectNames.add(index.name);
    parsedIndexes.push(index);
  }
  return validName && validKind && parsedFields && !invalidIndex
    ? {
        name,
        kind,
        fields: parsedFields,
        indexes: parsedIndexes,
      }
    : null;
}

export function parseCollectionUpdate(
  name: string,
  input: unknown,
  kind: CollectionDefinition["kind"],
  report?: ReportIssue,
): CollectionUpdate | null {
  if (
    !hasOnlyKeys(input, ["id", "parentRevision", "fields", "indexes", "rules"])
  ) {
    report?.({
      code: "invalid_object",
      message:
        "Send an apply ID, parent revision, and complete fields and indexes arrays.",
    });
    return null;
  }
  const { rules: inputRules } = input;
  const rules: RuleEdits = {};
  let invalidRules = false;
  if (inputRules !== undefined) {
    if (!hasOnlyKeys(inputRules, [...editableRuleOperations])) {
      report?.({
        field: "rules",
        code: "invalid_rules",
        message: "Use only list, view, create, update, and delete rule keys.",
      });
      invalidRules = true;
    } else
      for (const operation of editableRuleOperations) {
        const source = inputRules[operation];
        if (source === undefined) continue;
        if (source !== null && typeof source !== "string") {
          report?.({
            field: `rules.${operation}`,
            code: "invalid_rule_type",
            message: "Send rule source as text, or null to clear it.",
          });
          invalidRules = true;
          continue;
        }
        rules[operation] = source;
      }
  }
  const identity = parseSchemaApplyIdentity(input, report);
  const parsed = parseCollectionDefinition(
    {
      name,
      kind,
      fields: input.fields ?? null,
      indexes: input.indexes ?? null,
    },
    { exactFields: true, report },
  );
  if (!identity || !parsed || invalidRules || !Array.isArray(input.fields))
    return null;
  const schema = { ...identity, ...parsed };
  const explicitVisibility = new Set<string>();
  for (const field of input.fields) {
    if (
      typeof field === "object" &&
      field !== null &&
      "name" in field &&
      typeof field.name === "string" &&
      Object.hasOwn(field, "hidden")
    ) {
      explicitVisibility.add(field.name);
    }
  }
  return { schema, explicitVisibility, rules };
}

function compileColumn(field: FieldDefinition): string {
  const name = `"${field.name}"`;
  const required = field.required ? " NOT NULL" : "";
  const check = field.type === "boolean" ? ` CHECK (${name} IN (0, 1))` : "";
  const reference =
    field.type === "relation"
      ? ` REFERENCES "${field.target}" ("id") ON DELETE ${relationDeleteActions[field.onDelete ?? "restrict"]}`
      : "";
  return `${name} ${scalarTypes[field.type]}${required}${check}${reference}`;
}

function compileIndex(collection: string, index: IndexDefinition): string {
  const fields = index.fields.map((field) => `"${field}"`).join(", ");
  return `CREATE ${index.unique ? "UNIQUE " : ""}INDEX "${index.name}" ON "${collection}" (${fields})`;
}

function compileTableColumn(
  kind: CollectionDefinition["kind"],
  field: FieldDefinition,
): string {
  if (field.name === "id") return '"id" TEXT PRIMARY KEY NOT NULL';
  const unique = kind === "auth" && field.name === "email" ? " UNIQUE" : "";
  return `${compileColumn(field)}${unique}`;
}

export function compileCollection(collection: CollectionSchema): string[] {
  // The password definition governs input; only its verifier has a column.
  const columns = collection.fields
    .filter(({ name }) => !isPasswordInputField(collection.kind, name))
    .map((field) => compileTableColumn(collection.kind, field));
  return [
    `CREATE TABLE "${collection.name}" (${columns.join(", ")}) STRICT`,
    ...collection.indexes.map((index) => compileIndex(collection.name, index)),
  ];
}

function findAdditions<T extends { name: string }>(
  current: T[],
  desired: T[],
  preserveUnmentioned: boolean,
): T[] | null {
  const existing = new Map(current.map((entry) => [entry.name, entry]));
  const additions: T[] = [];
  for (const entry of desired) {
    const previous = existing.get(entry.name);
    if (!previous) additions.push(entry);
    else {
      // Both lists have been normalized by the same catalog parser.
      if (JSON.stringify(previous) !== JSON.stringify(entry)) return null;
      existing.delete(entry.name);
    }
  }
  return preserveUnmentioned || existing.size === 0 ? additions : null;
}

export function compileCollectionUpdate(
  current: CollectionSchema,
  desired: CollectionSchema,
  mode: "edit" | "snapshot" = "edit",
  allowUnchanged = false,
): {
  collection: CollectionSchema;
  statements: string[];
  indexNames: string[];
} | null {
  if (current.kind !== desired.kind) return null;
  const preserveUnmentioned = mode === "snapshot";
  const currentByName = new Map(
    current.fields.map((field) => [field.name, field]),
  );
  const desiredByName = new Map(
    desired.fields.map((field) => [field.name, field]),
  );
  if (
    protectedCollectionFields(desired.kind).some(
      ({ name }) => !currentByName.has(name) || !desiredByName.has(name),
    )
  )
    return null;

  const additions: FieldDefinition[] = [];
  for (const field of desired.fields) {
    const previous = currentByName.get(field.name);
    if (!previous) {
      additions.push(field);
      continue;
    }
    if (
      previous.type !== field.type ||
      previous.target !== field.target ||
      previous.onDelete !== field.onDelete ||
      previous.required !== field.required ||
      previous.generated !== field.generated ||
      (!isPasswordInputField(desired.kind, field.name) &&
        JSON.stringify(previous.checks) !== JSON.stringify(field.checks)) ||
      (preserveUnmentioned &&
        JSON.stringify(previous) !== JSON.stringify(field))
    ) {
      return null;
    }
  }

  const removals = preserveUnmentioned
    ? []
    : current.fields.filter(({ name }) => !desiredByName.has(name));
  const removedFieldNames = new Set(removals.map(({ name }) => name));
  const nextFields: FieldDefinition[] = [];
  let metadataChanged = false;
  for (const existing of current.fields) {
    if (preserveUnmentioned) {
      nextFields.push({ ...existing });
      continue;
    }
    const requested = desiredByName.get(existing.name);
    if (!requested) continue;
    if (JSON.stringify(requested) !== JSON.stringify(existing))
      metadataChanged = true;
    nextFields.push(requested);
  }
  nextFields.push(...additions.map((field) => ({ ...field })));

  const desiredIndexNames = new Set(desired.indexes.map(({ name }) => name));
  const removedIndexes = preserveUnmentioned
    ? []
    : current.indexes.filter(({ name }) => !desiredIndexNames.has(name));
  if (
    removedIndexes.some(
      (index) => !index.fields.some((field) => removedFieldNames.has(field)),
    )
  ) {
    return null;
  }
  const retainedIndexes = current.indexes.filter(
    (index) => !removedIndexes.includes(index),
  );
  const indexAdditions = findAdditions(
    retainedIndexes,
    desired.indexes,
    preserveUnmentioned,
  );
  if (
    !indexAdditions ||
    additions.some((field) => field.required) ||
    (!preserveUnmentioned &&
      !allowUnchanged &&
      !metadataChanged &&
      additions.length +
        removals.length +
        removedIndexes.length +
        indexAdditions.length ===
        0)
  ) {
    return null;
  }

  return {
    collection: {
      ...desired,
      fields: nextFields,
      indexes: [
        ...retainedIndexes.map((index) => ({ ...index })),
        ...indexAdditions.map((index) => ({ ...index })),
      ],
    },
    statements: [
      ...removedIndexes.map((index) => `DROP INDEX "${index.name}"`),
      ...removals.map(
        ({ name }) => `ALTER TABLE "${desired.name}" DROP COLUMN "${name}"`,
      ),
      ...additions.map(
        (field) =>
          `ALTER TABLE "${desired.name}" ADD COLUMN ${compileColumn(field)}`,
      ),
      ...indexAdditions.map((index) => compileIndex(desired.name, index)),
    ],
    indexNames: indexAdditions.map((index) => index.name),
  };
}
