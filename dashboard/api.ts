export {
  type Collection,
  type CollectionApply,
  type CollectionCatalog,
  type CollectionField,
  type CollectionIndex,
  type CollectionRules,
  createStackwickClient,
  type ListRecordsOptions,
  type RecordInput,
  type RecordPage,
  type RecordValue,
  type RuleOperation,
  StackwickApiError,
  type StackwickClient,
  type StackwickRecord,
  type UpdateCollectionInput,
} from "../packages/client/src/index.ts";

export const adminCollection = "__admins";
export const ruleOperations = [
  "list",
  "view",
  "create",
  "update",
  "delete",
] as const;
