import type { RecordPage, RecordValue } from "./types.js";

export type CollectionKind = "base" | "auth";
export type FieldType =
  "text" | "integer" | "real" | "boolean" | "timestamp" | "relation";

export interface FieldChecks {
  oneOf?: Exclude<RecordValue, null>[];
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
}

export interface CollectionField {
  name: string;
  type: FieldType;
  required: boolean;
  hidden: boolean;
  default?: RecordValue;
  checks?: FieldChecks;
  description?: string;
  generated?: "onCreate" | "onCreateAndUpdate";
  target?: string;
  onDelete?: "restrict" | "setNull" | "cascade";
}

export interface CollectionIndex {
  name: string;
  fields: string[];
  unique: boolean;
}

export type RuleOperation = "list" | "view" | "create" | "update" | "delete";
export type CollectionRules = Partial<Record<RuleOperation, string>>;
export type CollectionRuleEdits = Partial<Record<RuleOperation, string | null>>;

export type RulePreviewInput = {
  revision: string;
  source: string | null;
  caller: { collection: string; id: string } | null;
  query?: string;
} & ({ operation: "list" } | { operation: "view"; recordId: string });

export type RulePreviewResult =
  | { operation: "view"; allowed: boolean }
  | { operation: "list"; page: RecordPage };

export interface CollectionDefinition {
  name: string;
  kind: CollectionKind;
  fields: CollectionField[];
  indexes: CollectionIndex[];
}

export interface Collection extends CollectionDefinition {
  rules?: CollectionRules;
  isSystem: boolean;
}

export interface CollectionCatalog {
  revision: string;
  collections: Collection[];
}

export interface CollectionDetails {
  revision: string;
  collection: Collection;
}

export interface CollectionApply {
  revision: string;
  collection: Omit<Collection, "isSystem">;
}

export interface CollectionFieldInput
  extends Omit<CollectionField, "required" | "hidden"> {
  required?: boolean;
  hidden?: boolean;
}

export interface CollectionIndexInput {
  name: string;
  fields: readonly string[];
  unique?: boolean;
}

export interface SchemaApplyIdentity {
  id: string;
  parentRevision: string;
}

export interface CreateCollectionInput extends SchemaApplyIdentity {
  name: string;
  kind: CollectionKind;
  fields?: readonly CollectionFieldInput[];
  indexes?: readonly CollectionIndexInput[];
}

export interface UpdateCollectionInput extends SchemaApplyIdentity {
  fields: readonly CollectionFieldInput[];
  indexes: readonly CollectionIndexInput[];
  rules?: CollectionRuleEdits;
}

export interface SchemaSnapshot {
  version: 1;
  collections: CollectionDefinition[];
}

export interface SchemaSnapshotImport extends SchemaApplyIdentity {
  // The Worker validates definitions, including those loaded from disk.
  snapshot: { version: 1; collections: readonly unknown[] };
}

export interface SchemaSnapshotImportResult {
  revision: string;
  applied: boolean;
}
