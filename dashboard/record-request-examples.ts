import type {
  Collection,
  CollectionField,
  RecordValue,
  RuleOperation,
} from "./api";
import { isCredential, writableRecordFields } from "./record-fields.ts";

const methods = {
  list: "GET",
  view: "GET",
  create: "POST",
  update: "PATCH",
  delete: "DELETE",
} satisfies Record<RuleOperation, string>;

function exampleValue(
  collection: Collection,
  field: CollectionField,
): RecordValue {
  const { name, type, checks } = field;
  if (isCredential(collection, field)) {
    return name === "email" ? "USER_EMAIL" : "USER_PASSWORD";
  }
  if (collection.name === "__sessions") {
    if (name === "collection_name") return "AUTH_COLLECTION_NAME";
    if (name === "record_id") return "ACCOUNT_RECORD_ID";
  }
  if (checks?.oneOf?.length) return checks.oneOf[0];
  switch (type) {
    case "text":
      return "Example text";
    case "integer":
    case "real":
      return checks?.min ?? checks?.max ?? 0;
    case "boolean":
      return false;
    case "timestamp":
      return "2027-01-01T00:00:00.000Z";
    case "relation":
      return "RELATED_RECORD_ID";
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function recordRequestCurl(
  origin: string,
  collection: Collection,
  operation: RuleOperation,
): string | null {
  const recordsPath = `/api/collections/${encodeURIComponent(collection.name)}/records`;
  const suffix = {
    list: "?page=1&perPage=25",
    view: "/RECORD_ID",
    create: "",
    update: "/RECORD_ID",
    delete: "/RECORD_ID",
  }[operation];
  const url = new URL(`${recordsPath}${suffix}`, origin);
  const lines = [
    `curl --request ${methods[operation]} ${shellQuote(url.href)}`,
    "--header 'Authorization: Bearer YOUR_TOKEN'",
  ];
  if (operation === "create" || operation === "update") {
    let fields = writableRecordFields(collection, operation === "create");
    if (operation === "update") {
      const field =
        fields.find((field) => !isCredential(collection, field)) ?? fields[0];
      if (!field) return null;
      fields = [field];
    }
    const body = Object.fromEntries(
      fields.map((field) => [field.name, exampleValue(collection, field)]),
    );
    lines.push(
      "--header 'Content-Type: application/json'",
      `--data-binary ${shellQuote(JSON.stringify(body, null, 2))}`,
    );
  }
  return lines.join(" \\\n  ");
}
