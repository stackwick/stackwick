import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type {
  Collection,
  RecordValue,
  StackwickClient,
  StackwickRecord,
} from "./api";
import { downloadFile } from "./download-file";
import {
  RecordBrowseControls,
  type RecordBrowseOptions,
} from "./record-browse-controls";
import { exportRecordCsv } from "./record-csv";
import { recordTableFields } from "./record-fields";
import { RecordForm } from "./record-form";
import { RecordRequests } from "./record-requests";

export function Records({
  collection,
  api,
  onSettings,
}: {
  collection: Collection;
  api: StackwickClient;
  onSettings: () => void;
}) {
  const [page, setPage] = useState(1);
  const [record, setRecord] = useState<StackwickRecord | null>(null);
  const [creating, setCreating] = useState(false);
  const [showRequests, setShowRequests] = useState(false);
  const [browse, setBrowse] = useState<RecordBrowseOptions>({});
  const client = useQueryClient();
  const recordFields = recordTableFields(collection);
  const options = {
    filter: recordFields.some(({ name }) => name === browse.filter?.field)
      ? browse.filter
      : undefined,
    sort: recordFields.some(({ name }) => name === browse.sort?.field)
      ? browse.sort
      : undefined,
  };
  const browseKey = JSON.stringify([options.filter, options.sort]);
  const recordPages = ["records", collection.name];
  const result = useQuery({
    queryKey: [...recordPages, browseKey, page],
    queryFn: ({ signal }) =>
      api.listRecords(collection.name, { ...options, page, signal }),
    placeholderData: (previous, query) =>
      query?.queryKey[2] === browseKey ? previous : undefined,
  });
  const data = result.data;
  const pageOffset = data ? (data.page - 1) * data.perPage : 0;
  const availablePage =
    data && !result.isPlaceholderData ? Math.max(1, data.totalPages) : page;
  useEffect(() => {
    if (page > availablePage) setPage(availablePage);
  }, [page, availablePage]);

  const exportRequest = useRef<AbortController | null>(null);
  useEffect(() => () => exportRequest.current?.abort(), []);
  const exportCsv = useMutation({
    gcTime: 0,
    async mutationFn(input: {
      options: RecordBrowseOptions;
      signal: AbortSignal;
    }) {
      const csv = await exportRecordCsv(
        api,
        collection.name,
        input.options,
        input.signal,
      );
      if (!input.signal.aborted) downloadFile(csv, `${collection.name}.csv`);
    },
    onSettled() {
      exportRequest.current = null;
    },
  });

  function downloadRecords() {
    if (exportRequest.current) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    exportCsv.mutate({ options, signal: controller.signal });
  }

  return (
    <>
      <div className="collection-toolbar">
        <div className="collection-title">
          <p className="workspace-eyebrow">Records</p>
          <div>
            <h1>{collection.name}</h1>
            <span className="badge">
              {collection.isSystem
                ? "System"
                : collection.kind === "auth"
                  ? "Auth"
                  : "Base"}
            </span>
          </div>
        </div>
        <div className="toolbar-actions">
          <button type="button" onClick={onSettings}>
            Collection settings
          </button>
          <button type="button" onClick={() => setShowRequests(true)}>
            API requests
          </button>
          <button
            type="button"
            onClick={downloadRecords}
            disabled={exportCsv.isPending}
          >
            {exportCsv.isPending ? "Exporting…" : "Export CSV"}
          </button>
          <button
            type="button"
            onClick={() => result.refetch()}
            disabled={result.isFetching}
          >
            Refresh
          </button>
          {(options.filter || data?.totalItems !== 0 || result.isError) && (
            <button
              type="button"
              className="primary"
              onClick={() => setCreating(true)}
            >
              New record
            </button>
          )}
        </div>
      </div>
      <RecordBrowseControls
        fields={recordFields}
        options={options}
        onApply={(next) => {
          setBrowse(next);
          setPage(1);
        }}
      />
      {exportCsv.error && (
        <p role="alert" className="notice">
          CSV export failed. {exportCsv.error.message}
        </p>
      )}
      {result.isPending && (
        <p role="status" className="notice">
          Loading records…
        </p>
      )}
      {result.isError && (
        <p role="alert" className="notice">
          {result.error.message}
        </p>
      )}
      {data?.items.length ? (
        <section
          className="table-scroll"
          aria-label="Record table"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to scroll the table even when a column has no controls.
          tabIndex={0}
        >
          <table
            aria-label={`${collection.name} records`}
            aria-busy={result.isPlaceholderData}
          >
            <thead>
              <tr>
                <th scope="col" className="record-open-cell">
                  Open
                </th>
                {recordFields.map(({ name, type }) => (
                  <th key={name} scope="col" title={type}>
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.items.map((item) => (
                <tr key={item.id}>
                  <td className="record-open-cell">
                    <button
                      type="button"
                      className="inspect"
                      aria-label={`Inspect record ${item.id}`}
                      title="Inspect record"
                      disabled={result.isPlaceholderData}
                      onClick={() => setRecord(item)}
                    >
                      →
                    </button>
                  </td>
                  {recordFields.map(({ name, type }) => (
                    <td
                      key={name}
                      className={
                        type === "timestamp" ? "record-timestamp" : undefined
                      }
                    >
                      {name === "id" ? (
                        <CopyId id={item.id} compact />
                      ) : (
                        <Value
                          value={
                            Object.hasOwn(item, name) ? item[name] : undefined
                          }
                        />
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : (
        data &&
        !result.isError &&
        (data.totalItems ? (
          <p className="notice">No records on this page.</p>
        ) : options.filter ? (
          <section className="workspace-empty">
            <h2>No matching records</h2>
            <p>Change or clear the filter to see more records.</p>
          </section>
        ) : (
          <section className="workspace-empty">
            <h2>No records yet</h2>
            <p>
              Create a record here or use the API to send data to this
              collection.
            </p>
            <div className="toolbar-actions">
              <button
                type="button"
                className="primary"
                onClick={() => setCreating(true)}
              >
                Create first record
              </button>
              <button type="button" onClick={() => setShowRequests(true)}>
                View API examples
              </button>
            </div>
          </section>
        ))
      )}
      {!!data?.totalItems && (
        <footer className="pagination">
          <span>
            {data.items.length
              ? `${pageOffset + 1}–${pageOffset + data.items.length} of ${data.totalItems}`
              : `${data.totalItems} records`}
          </span>
          <nav aria-label="Record pages">
            <button
              type="button"
              aria-label="Previous page"
              disabled={page <= 1 || result.isPlaceholderData}
              onClick={() => setPage(page - 1)}
            >
              ‹
            </button>
            <span aria-live="polite">
              Page {data.page} of {data.totalPages}
            </span>
            <button
              type="button"
              aria-label="Next page"
              disabled={page >= data.totalPages || result.isPlaceholderData}
              onClick={() => setPage(page + 1)}
            >
              ›
            </button>
          </nav>
        </footer>
      )}
      {showRequests && (
        <RecordRequests
          collection={collection}
          onClose={() => setShowRequests(false)}
        />
      )}
      {(record || creating) && (
        <RecordDrawer
          collection={collection}
          record={record}
          api={api}
          onClose={() => {
            setRecord(null);
            setCreating(false);
          }}
          onSaved={(saved) => {
            setCreating(false);
            setRecord(saved);
            // An edit can move a row to a different page or out of a filter.
            void client.invalidateQueries({ queryKey: recordPages });
          }}
          onDeleted={() => {
            // Foreign-key actions can change records in any referencing collection.
            void client.invalidateQueries({ queryKey: ["records"] });
          }}
        />
      )}
    </>
  );
}

function RecordDrawer({
  collection,
  record,
  api,
  onClose,
  onSaved,
  onDeleted,
}: {
  collection: Collection;
  record: StackwickRecord | null;
  api: StackwickClient;
  onClose: () => void;
  onSaved: (record: StackwickRecord) => void;
  onDeleted: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pending, setPending] = useState(false);
  const heading = confirmDelete
    ? "Delete record"
    : editing
      ? "Edit record"
      : record
        ? "Inspect record"
        : "New record";
  const remove = useMutation({
    gcTime: 0,
    mutationFn: (id: string) => api.deleteRecord(collection.name, id),
    onSuccess() {
      onDeleted();
      dialog.current?.close();
    },
  });
  const busy = pending || remove.isPending;
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="drawer record-drawer"
      aria-labelledby="record-heading"
      onClose={onClose}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
    >
      <header className="drawer-header">
        <div>
          <p>{collection.name}</p>
          <h2
            id="record-heading"
            key={heading}
            ref={(node) => node?.focus()}
            tabIndex={-1}
          >
            {heading}
          </h2>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => dialog.current?.close()}
        >
          Close
        </button>
      </header>
      {record && confirmDelete ? (
        <>
          <div className="drawer-body confirm-body">
            <div className="confirm-card">
              <p>
                Delete record <code>{record.id}</code> from{" "}
                <strong>{collection.name}</strong>?
              </p>
              <p>
                This cannot be undone. Relation policies can block the deletion,
                clear links, or also delete referencing records.
              </p>
              {remove.error && (
                <p className="errors" role="alert">
                  {remove.error.message}
                </p>
              )}
            </div>
          </div>
          <footer className="drawer-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                remove.reset();
                setConfirmDelete(false);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => remove.mutate(record.id)}
            >
              {remove.isPending ? "Deleting…" : "Delete record"}
            </button>
          </footer>
        </>
      ) : !record || editing ? (
        <RecordForm
          collection={collection}
          record={record}
          api={api}
          onCancel={() =>
            record ? setEditing(false) : dialog.current?.close()
          }
          onPending={setPending}
          onSaved={(saved) => {
            onSaved(saved);
            setEditing(false);
          }}
        />
      ) : (
        <>
          <div className="drawer-body record-view">
            <table
              className="record-preview"
              aria-label={`${collection.name} record preview`}
            >
              <tbody>
                {collection.fields
                  .filter(({ hidden }) => !hidden)
                  .map(({ name, type }) => (
                    <tr key={name}>
                      <th scope="row">
                        <code>{name}</code>
                        <span>{type}</span>
                      </th>
                      <td>
                        {name === "id" ? (
                          <CopyId id={record.id} />
                        ) : (
                          <Value
                            value={
                              Object.hasOwn(record, name)
                                ? record[name]
                                : undefined
                            }
                          />
                        )}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          <footer className="drawer-actions">
            <button
              type="button"
              className="danger-outline"
              onClick={() => setConfirmDelete(true)}
            >
              Delete record
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => setEditing(true)}
            >
              Edit record
            </button>
          </footer>
        </>
      )}
    </dialog>
  );
}

function Value({ value }: { value: RecordValue | undefined }) {
  if (value === undefined) return <span className="muted">Not present</span>;
  if (value === null) return <code className="muted">null</code>;
  if (value === "") return <span className="muted">Empty string</span>;
  if (typeof value === "boolean")
    return (
      <span className={`badge ${value ? "positive" : ""}`}>
        {String(value)}
      </span>
    );
  return <span className="value">{value}</span>;
}

function CopyId({ id, compact = false }: { id: string; compact?: boolean }) {
  const [status, setStatus] = useState("");
  const label =
    compact && id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
  async function copy() {
    try {
      await navigator.clipboard.writeText(id);
      setStatus("Copied");
    } catch {
      setStatus("Could not copy");
    }
  }

  return (
    <span className="copy-id">
      <button
        type="button"
        className="id-button"
        aria-label={`Copy ID ${id}`}
        title={compact ? id : undefined}
        onClick={copy}
      >
        <span aria-hidden="true">⧉</span> <code>{label}</code>
      </button>
      <small role="status">{status}</small>
    </span>
  );
}
