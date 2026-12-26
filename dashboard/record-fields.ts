import type { Collection, CollectionField } from "./api";

type RecordFieldCollection = Pick<Collection, "name" | "kind" | "fields">;

export function recordTableFields(collection: RecordFieldCollection) {
  const visible = collection.fields.filter(
    ({ name, hidden }) =>
      (name === "id" || !hidden) &&
      !(
        collection.kind === "auth" &&
        ["email", "password", "password_verifier"].includes(name)
      ) &&
      !(collection.name === "__sessions" && name === "token_verifier"),
  );
  return [
    ...visible.filter(({ name }) => name === "id"),
    ...visible.filter(({ name, generated }) => name !== "id" && !generated),
    ...visible.filter(({ generated }) => generated),
  ];
}

export function writableRecordFields(
  collection: RecordFieldCollection,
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

export function isCredential(
  collection: Pick<Collection, "kind">,
  field: CollectionField,
) {
  return (
    collection.kind === "auth" &&
    (field.name === "email" || field.name === "password")
  );
}
