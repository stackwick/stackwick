import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type {
  Collection,
  RecordPage,
  RecordValue,
  StackwickClient,
  StackwickRecord,
} from "./api";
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
  const client = useQueryClient();
  const recordPages = ["records", collection.name];
  const result = useQuery({
    queryKey: [...recordPages, page],
    queryFn: ({ signal }) => api.listRecords(collection.name, { page, signal }),
    placeholderData: keepPreviousData,
  });
  // Hidden fields, including the session verifier, never appear in record responses.
  const visible = collection.fields.filter(
    ({ name, hidden }) =>
      !hidden &&
      !(collection.name === "__sessions" && name === "token_verifier"),
  );
  const data = result.data;
  const availablePage =
    data && !result.isPlaceholderData ? Math.max(1, data.totalPages) : page;
  useEffect(() => {
    if (page > availablePage) setPage(availablePage);
  }, [page, availablePage]);

  return (
    <>
      <div className="collection-toolbar">
        <h1>
          <span>Collections / </span>
          {collection.name}
        </h1>
        <div className="toolbar-actions">
          <button type="button" onClick={onSettings}>
            Collection settings
          </button>
          <button type="button" onClick={() => setShowRequests(true)}>
            API requests
          </button>
          <button
            type="button"
            onClick={() => result.refetch()}
            disabled={result.isFetching}
          >
            Refresh
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => setCreating(true)}
          >
            New record
          </button>
        </div>
      </div>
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
      <div className="table-scroll">
        {data?.items.length ? (
          <table
            aria-label={`${collection.name} records`}
            aria-busy={result.isPlaceholderData}
          >
            <thead>
              <tr>
                {visible.map(({ name, type }) => (
                  <th key={name} scope="col" title={type}>
                    {name}
                  </th>
                ))}
                <th scope="col">Inspect</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((item) => (
                <tr key={item.id}>
                  {visible.map(({ name }) => (
                    <td key={name}>
                      {name === "id" ? (
                        <CopyId id={item.id} />
                      ) : (
                        <Value
                          value={
                            Object.hasOwn(item, name) ? item[name] : undefined
                          }
                        />
                      )}
                    </td>
                  ))}
                  <td>
                    <button
                      type="button"
                      className="inspect"
                      aria-label={`Inspect record ${item.id}`}
                      disabled={result.isPlaceholderData}
                      onClick={() => setRecord(item)}
                    >
                      →
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          data && (
            <p className="notice">
              {data.totalItems
                ? "No records on this page."
                : "No records in this collection yet."}
            </p>
          )
        )}
      </div>
      {data && (
        <footer className="pagination">
          <span>Total: {data.totalItems}</span>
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
              {data.totalPages
                ? `Page ${data.page} of ${data.totalPages}`
                : "No pages"}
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
            client.setQueriesData<RecordPage>(
              { queryKey: recordPages },
              (previous) =>
                previous && {
                  ...previous,
                  items: previous.items.map((item) =>
                    item.id === saved.id ? saved : item,
                  ),
                },
            );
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

function CopyId({ id }: { id: string }) {
  const [status, setStatus] = useState("");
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
        onClick={copy}
      >
        <span aria-hidden="true">⧉</span> <code>{id}</code>
      </button>
      <small role="status">{status}</small>
    </span>
  );
}
