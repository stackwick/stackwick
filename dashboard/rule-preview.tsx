import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import type {
  Collection,
  CollectionRules,
  RulePreviewInput,
  StackwickClient,
  StackwickRecord,
} from "./api";

function recordLabel(record: StackwickRecord) {
  const label = record.title ?? record.name ?? record.display_name;
  return typeof label === "string" && label.trim()
    ? `${label.slice(0, 60)} · ${record.id}`
    : record.id;
}

function PreviewRecordPicker({
  api,
  collection,
  label,
  value,
  onChange,
}: {
  api: StackwickClient;
  collection: string;
  label: string;
  value: string;
  onChange: (id: string) => void;
}) {
  const id = useId();
  const [page, setPage] = useState(1);
  const records = useQuery({
    queryKey: ["rule-preview-records", collection, page],
    queryFn: ({ signal }) => api.listRecords(collection, { page, signal }),
    staleTime: 0,
  });
  const items = records.data?.items ?? [];

  function changePage(next: number) {
    onChange("");
    setPage(next);
  }

  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={!items.length}
      >
        <option value="">
          {records.isPending
            ? "Loading…"
            : items.length
              ? "Choose a record"
              : "No records on this page"}
        </option>
        {items.map((record) => (
          <option key={record.id} value={record.id}>
            {recordLabel(record)}
          </option>
        ))}
      </select>
      {records.isError && (
        <p role="alert">
          Records could not be loaded.{" "}
          <button type="button" onClick={() => records.refetch()}>
            Retry
          </button>
        </p>
      )}
      {(page > 1 || (records.data?.totalPages ?? 0) > 1) && (
        <div className="rule-preview-controls">
          <button
            type="button"
            disabled={page === 1}
            onClick={() => changePage(page - 1)}
          >
            Previous
          </button>
          <span className="field-help">Page {page}</span>
          <button
            type="button"
            disabled={page >= (records.data?.totalPages ?? 0)}
            onClick={() => changePage(page + 1)}
          >
            Next
          </button>
        </div>
      )}
    </div>
  );
}

interface RulePreviewProps {
  api: StackwickClient;
  collection: string;
  revision: string;
  catalog: readonly Collection[];
  rules: CollectionRules;
}

export function RulePreviewPanel(props: RulePreviewProps) {
  const [open, setOpen] = useState(false);
  return (
    <section className="rule-card" aria-label="Rule preview">
      <div className="rule-heading">
        <strong>Preview read access</strong>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Close preview" : "Open preview"}
        </button>
      </div>
      {open && <RulePreview {...props} />}
    </section>
  );
}

function RulePreview({
  api,
  collection,
  revision,
  catalog,
  rules,
}: RulePreviewProps) {
  const id = useId();
  const [operation, setOperation] = useState<"view" | "list">("view");
  const [recordId, setRecordId] = useState("");
  const [accountCollection, setAccountCollection] = useState("");
  const [accountId, setAccountId] = useState("");
  const [query, setQuery] = useState("");
  const source = rules[operation] ?? null;
  const preview = useMutation({
    gcTime: 0,
    mutationFn: (input: RulePreviewInput) => api.previewRule(collection, input),
  });
  const current = preview.variables?.source === source;
  const result = current ? preview.data : undefined;
  const error = current ? preview.error : undefined;
  const ready =
    (operation === "list" || !!recordId) && (!accountCollection || !!accountId);

  function run() {
    if (!ready || preview.isPending) return;
    const caller = accountCollection
      ? { collection: accountCollection, id: accountId }
      : null;
    const input = { revision, source, caller, query };
    preview.mutate(
      operation === "view"
        ? { ...input, operation, recordId }
        : { ...input, operation },
    );
  }

  return (
    <>
      <p className="field-help">
        Tests the draft rule against saved fields and records. An account is
        simulated, so its session is not checked. Nothing is saved.
      </p>
      <fieldset className="rule-preview-fields" disabled={preview.isPending}>
        <div className="schema-grid">
          <div className="field">
            <label htmlFor={`${id}-operation`}>Operation</label>
            <select
              id={`${id}-operation`}
              value={operation}
              onChange={(event) => {
                setOperation(event.target.value === "list" ? "list" : "view");
                setRecordId("");
                preview.reset();
              }}
            >
              <option value="view">View</option>
              <option value="list">List</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${id}-caller`}>Simulated caller</label>
            <select
              id={`${id}-caller`}
              value={accountCollection}
              onChange={(event) => {
                setAccountCollection(event.target.value);
                setAccountId("");
                preview.reset();
              }}
            >
              <option value="">Anonymous</option>
              {catalog
                .filter(({ kind, isSystem }) => kind === "auth" && !isSystem)
                .map(({ name }) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
            </select>
          </div>
        </div>
        {operation === "view" && (
          <PreviewRecordPicker
            api={api}
            collection={collection}
            label="Record to view"
            value={recordId}
            onChange={(id) => {
              setRecordId(id);
              preview.reset();
            }}
          />
        )}
        {accountCollection && (
          <PreviewRecordPicker
            key={accountCollection}
            api={api}
            collection={accountCollection}
            label="Caller account"
            value={accountId}
            onChange={(id) => {
              setAccountId(id);
              preview.reset();
            }}
          />
        )}
        <div className="field">
          <label htmlFor={`${id}-query`}>Query string (optional)</label>
          <input
            id={`${id}-query`}
            value={query}
            placeholder={
              operation === "list" ? "page=1&perPage=10" : "key=value"
            }
            onChange={(event) => {
              setQuery(event.target.value);
              preview.reset();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                run();
              }
            }}
          />
        </div>
        <div className="rule-preview-controls">
          <button type="button" disabled={!ready} onClick={run}>
            Run preview
          </button>
          {preview.isPending && <span role="status">Running preview…</span>}
        </div>
      </fieldset>
      {error && (
        <p className="errors" role="alert">
          {error.message}
        </p>
      )}
      {result?.operation === "view" && (
        <p className="preview-outcome" role="status">
          <strong>{result.allowed ? "Would allow" : "Would deny"}</strong>
          {result.allowed
            ? " · The caller would be able to view this record."
            : " · The caller would not be able to view this record."}
        </p>
      )}
      {result?.operation === "list" && (
        <div className="preview-outcome">
          <p role="status">
            <strong>
              {result.page.totalItems} matching{" "}
              {result.page.totalItems === 1 ? "record" : "records"}
            </strong>
            {" · "}Showing {result.page.items.length} on page {result.page.page}
            .
          </p>
          {!!result.page.items.length && (
            <ul>
              {result.page.items.map((record) => (
                <li key={record.id}>{recordLabel(record)}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
