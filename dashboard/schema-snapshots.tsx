import { useMutation } from "@tanstack/react-query";
import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { StackwickApiError, type StackwickClient } from "./api";
import { IssueList } from "./schema-fields";

const maxSnapshotBytes = 1024 * 1024;

interface SnapshotFile {
  fileName: string;
  document: { version: 1; collections: unknown[] };
  names: string[];
}

function readSnapshot(document: unknown, fileName: string): SnapshotFile {
  if (
    typeof document !== "object" ||
    document === null ||
    !("version" in document) ||
    document.version !== 1 ||
    !("collections" in document) ||
    !Array.isArray(document.collections)
  ) {
    throw new Error(
      "Choose a version 1 schema snapshot with a collections array.",
    );
  }
  return {
    fileName,
    document: document as SnapshotFile["document"],
    names: document.collections.map((collection: unknown) =>
      typeof collection === "object" &&
      collection !== null &&
      "name" in collection &&
      typeof collection.name === "string"
        ? collection.name
        : "(unnamed)",
    ),
  };
}

export function SchemaSnapshots({
  api,
  revision,
  onClose,
  onCatalogChanged,
}: {
  api: StackwickClient;
  revision: string;
  onClose: () => void;
  onCatalogChanged: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [file, setFile] = useState<SnapshotFile | null>(null);
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState("");
  const [status, setStatus] = useState("");
  const [destinationRevision, setDestinationRevision] = useState(revision);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  const download = useMutation({
    gcTime: 0,
    mutationFn: () => api.exportSchemaSnapshot(),
    onSuccess(snapshot) {
      const blob = new Blob([`${JSON.stringify(snapshot, null, 2)}\n`], {
        type: "application/json",
      });
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = "stackwick-schema.json";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(href), 30_000);
    },
  });
  const apply = useMutation({
    gcTime: 0,
    mutationFn: (snapshot: SnapshotFile["document"]) =>
      api.importSchemaSnapshot({
        id: crypto.randomUUID(),
        parentRevision: destinationRevision,
        snapshot,
      }),
    onSuccess(result) {
      setDestinationRevision(result.revision);
      setFile(null);
      setStatus(
        result.applied ? "Snapshot applied." : "No schema changes needed.",
      );
      if (result.applied) onCatalogChanged();
    },
  });
  const refresh = useMutation({
    gcTime: 0,
    mutationFn: () => api.listCollections(),
    onSuccess(catalog) {
      setDestinationRevision(catalog.revision);
      setStatus("Destination refreshed. Review the file before applying.");
      apply.reset();
      onCatalogChanged();
    },
  });
  const failure =
    apply.error instanceof StackwickApiError ? apply.error : undefined;
  const issues =
    failure?.messages.map((message, index) => {
      const path = failure.details?.[index]?.field;
      return { message: path ? `${path}: ${message}` : message };
    }) ?? (apply.error ? [{ message: apply.error.message }] : []);
  const busy =
    reading || download.isPending || apply.isPending || refresh.isPending;
  const previewNames = file ? Array.from(new Set(file.names)).slice(0, 12) : [];

  async function selectFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const selected = input.files?.[0];
    input.value = "";
    if (!selected) return;
    setFile(null);
    setStatus("");
    setFileError("");
    apply.reset();
    if (selected.size > maxSnapshotBytes) {
      setFileError("Choose a snapshot smaller than 1 MiB.");
      return;
    }
    setReading(true);
    try {
      setFile(readSnapshot(JSON.parse(await selected.text()), selected.name));
    } catch (error) {
      setFileError(
        error instanceof SyntaxError
          ? "The selected file is not valid JSON."
          : error instanceof Error
            ? error.message
            : "Could not read the snapshot.",
      );
    } finally {
      setReading(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="drawer snapshot-drawer-dialog"
      aria-labelledby="snapshots-heading"
      onClose={onClose}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
    >
      <header className="drawer-header">
        <div>
          <p>Schema</p>
          <h2 id="snapshots-heading">Schema snapshots</h2>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => dialog.current?.close()}
        >
          Close
        </button>
      </header>
      <div className="drawer-body snapshot-body">
        <section className="snapshot-section" aria-labelledby="export-heading">
          <h3 id="export-heading">Export schema</h3>
          <p className="field-help">
            Download application collection definitions as version 1 JSON.
            Snapshots exclude records, accounts, sessions, system definitions,
            and API rules.
          </p>
          {download.error && (
            <IssueList issues={[{ message: download.error.message }]} />
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => download.mutate()}
          >
            Export snapshot
          </button>
        </section>
        <section className="snapshot-section" aria-labelledby="import-heading">
          <h3 id="import-heading">Import schema</h3>
          <p className="field-help">
            Preview a local file, then apply compatible additions to this
            instance. Existing records and destination-only definitions stay in
            place.
          </p>
          <div className="field">
            <label htmlFor="snapshot-file">Snapshot file</label>
            <input
              id="snapshot-file"
              type="file"
              accept=".json,application/json"
              disabled={busy}
              onChange={selectFile}
            />
          </div>
          {fileError && <IssueList issues={[{ message: fileError }]} />}
          {file && (
            <div className="snapshot-preview">
              <p>
                <strong>{file.fileName}</strong> · {file.names.length}{" "}
                collection definitions
              </p>
              {previewNames.length > 0 && (
                <ul>
                  {previewNames.map((name) => (
                    <li key={name}>
                      <code>{name}</code>
                    </li>
                  ))}
                </ul>
              )}
              {file.names.length > previewNames.length && (
                <p>And {file.names.length - previewNames.length} more.</p>
              )}
            </div>
          )}
          <p className="field-help">
            Destination revision: <code>{destinationRevision}</code>
          </p>
          <IssueList issues={issues} />
          {refresh.error && (
            <IssueList issues={[{ message: refresh.error.message }]} />
          )}
          {status && (
            <p role="status" className="snapshot-status">
              {status}
            </p>
          )}
          <div className="toolbar-actions">
            {apply.error instanceof StackwickApiError &&
              apply.error.status === 409 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => refresh.mutate()}
                >
                  Refresh destination
                </button>
              )}
            <button
              type="button"
              className="primary"
              disabled={!file || busy}
              onClick={() => {
                if (file) {
                  setStatus("");
                  apply.mutate(file.document);
                }
              }}
            >
              {apply.isPending ? "Applying…" : "Apply snapshot"}
            </button>
          </div>
        </section>
      </div>
    </dialog>
  );
}
