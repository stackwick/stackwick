import type { RecordValue, StackwickClient } from "./api";
import type { RecordBrowseOptions } from "./record-browse-controls";
import { recordTableFields } from "./record-fields.ts";

function csvCell(value: RecordValue | undefined): string {
  if (value == null) return "";
  let text = String(value);
  // Preserve numeric values while keeping user-provided text from becoming
  // a spreadsheet formula, including after leading whitespace or controls.
  if (
    typeof value === "string" &&
    (/^[\t\r\n]/.test(text) || /^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]/u.test(text))
  ) {
    text = `'${text}`;
  }
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export async function exportRecordCsv(
  api: Pick<StackwickClient, "getCollection" | "listRecords">,
  collection: string,
  options: RecordBrowseOptions,
  signal: AbortSignal,
): Promise<Blob> {
  signal.throwIfAborted();
  const schema = await api.getCollection(collection, { signal });
  const columns = recordTableFields(schema.collection).map(({ name }) => name);
  const chunks = [`\uFEFF${columns.map(csvCell).join(",")}\r\n`];
  const ids = new Set<string>();

  // Match the records view's request parameters, including its default page
  // size. Rules can depend on the submitted query parameters.
  const listPage = (page: number) =>
    api.listRecords(collection, { ...options, page, signal });
  const first = await listPage(1);
  const { totalItems, totalPages, perPage } = first;
  const changed = "The matching records changed during export. Try again.";
  for (let page = 1; page <= Math.max(1, totalPages); page++) {
    signal.throwIfAborted();
    const listing = page === 1 ? first : await listPage(page);
    const expectedRows = Math.min(perPage, totalItems - ids.size);
    if (
      listing.page !== page ||
      listing.totalItems !== totalItems ||
      listing.totalPages !== totalPages ||
      listing.perPage !== perPage ||
      listing.items.length !== expectedRows
    )
      throw new Error(changed);

    const rows = listing.items.map((record) => {
      if (ids.has(record.id)) throw new Error(changed);
      ids.add(record.id);
      const cells = columns.map((name) =>
        csvCell(Object.hasOwn(record, name) ? record[name] : undefined),
      );
      return `${cells.join(",")}\r\n`;
    });
    chunks.push(rows.join(""));
  }
  if (ids.size !== totalItems) throw new Error(changed);
  signal.throwIfAborted();
  const current = await api.getCollection(collection, { signal });
  if (current.revision !== schema.revision)
    throw new Error("The collection schema changed during export. Try again.");
  signal.throwIfAborted();
  return new Blob(chunks, { type: "text/csv;charset=utf-8" });
}
