import type { FieldDefinition } from "../schema/collection-definition";
import { type FieldValue, isFieldScalar } from "../schema/field-values";
import type { InputResult } from "../validation";
import type { StoredRecordValue } from "./values";

export interface RecordListOptions {
  filter?: { field: string; value: FieldValue };
  sort?: { field: string; direction: "asc" | "desc" };
}

function invalid<T>(
  field: string,
  message: string,
  code = "invalid_option",
): InputResult<T> {
  return { issues: [{ code, field, message }] };
}

export function parseRecordListOptions(
  query: URLSearchParams,
): InputResult<RecordListOptions> {
  for (const field of ["filterField", "filterValue", "sort", "direction"]) {
    if (query.getAll(field).length > 1)
      return invalid(
        field,
        "Send only one value for this option.",
        "repeated_option",
      );
  }
  const filterField = query.get("filterField");
  const filterValue = query.get("filterValue");
  const sort = query.get("sort");
  const direction = query.get("direction") ?? "asc";
  const options: RecordListOptions = {};

  if (filterField !== null || filterValue !== null) {
    if (!filterField)
      return invalid("filterField", "Choose a field to filter.");
    if (filterValue === null)
      return invalid("filterValue", "Send an exact value to match.");
    let value: unknown;
    try {
      value = JSON.parse(filterValue);
    } catch {
      return invalid("filterValue", "Send a JSON scalar as the filter value.");
    }
    if (
      value !== null &&
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      !(typeof value === "number" && Number.isFinite(value))
    )
      return invalid("filterValue", "Send a JSON scalar as the filter value.");
    options.filter = { field: filterField, value };
  }
  if (sort !== null || query.has("direction")) {
    if (!sort) return invalid("sort", "Choose a field to sort.");
    if (direction !== "asc" && direction !== "desc")
      return invalid("direction", 'Sort direction must be "asc" or "desc".');
    options.sort = { field: sort, direction };
  }
  return { value: options };
}

interface ListSelection {
  predicate: string;
  bindings: StoredRecordValue[];
  order?: string;
}

export function selectRecordList(
  visible: readonly FieldDefinition[],
  options: RecordListOptions,
): InputResult<ListSelection> {
  const selection: ListSelection = { predicate: "1", bindings: [] };
  if (options.filter) {
    const { field, value } = options.filter;
    const definition = visible.find(({ name }) => name === field);
    if (!definition)
      return invalid(
        "filterField",
        "Choose a visible field to filter.",
        "field_not_visible",
      );
    if (
      (value === null && definition.required) ||
      (value !== null && !isFieldScalar(definition.type, value))
    )
      return invalid(
        "filterValue",
        `Send a value matching the field's ${definition.type} type and nullability.`,
        "invalid_type",
      );
    selection.predicate = `"${definition.name}" COLLATE BINARY IS ?`;
    selection.bindings = [typeof value === "boolean" ? Number(value) : value];
  }
  if (options.sort) {
    const definition = visible.find(({ name }) => name === options.sort?.field);
    if (!definition)
      return invalid(
        "sort",
        "Choose a visible field to sort.",
        "field_not_visible",
      );
    const column = `"${definition.name}"`;
    const direction = options.sort.direction === "desc" ? "DESC" : "ASC";
    // Canonical timestamps may have signed extended years. Sort the year
    // numerically, then sort the month through milliseconds as text.
    const fieldOrder =
      definition.type === "timestamp"
        ? `CAST(${column} AS INTEGER) ${direction}, substr(${column}, -20) COLLATE BINARY ${direction}`
        : `${column} COLLATE BINARY ${direction}`;
    selection.order =
      definition.name === "id" ? fieldOrder : `${fieldOrder}, id ASC`;
  }
  return { value: selection };
}
