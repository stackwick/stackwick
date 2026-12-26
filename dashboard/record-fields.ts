import type { Collection, CollectionField } from "./api";

export function writableRecordFields(
  collection: Collection,
  creating: boolean,
) {
  const session = collection.name === "__sessions";
  return collection.fields.filter(
    ({ name, generated }) =>
      name !== "id" &&
      !generated &&
      !(collection.kind === "auth" && name === "password_verifier") &&
      !(session && (name === "token_verifier" || name === "created_at")) &&
      !(
        session &&
        !creating &&
        (name === "collection_name" || name === "record_id")
      ),
  );
}

export function isCredential(collection: Collection, field: CollectionField) {
  return (
    collection.kind === "auth" &&
    (field.name === "email" || field.name === "password")
  );
}
