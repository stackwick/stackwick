import { useEffect, useRef, useState } from "react";
import { type Collection, type RuleOperation, ruleOperations } from "./api";
import { recordRequestCurl } from "./record-request-examples";

const requestExamples = {
  list: {
    label: "List",
    help: "List records with page and perPage. The result includes records and pagination totals.",
  },
  view: { label: "View", help: "Fetch one record by its ID." },
  create: {
    label: "Create",
    help: "Send a JSON object with the fields to set. Nullable fields and fields with defaults can be omitted.",
  },
  update: {
    label: "Update",
    help: "Send only the fields you want to change. Omitted fields keep their current values.",
  },
  delete: {
    label: "Delete",
    help: "Delete one record by its ID. A successful response contains null data.",
  },
} satisfies Record<RuleOperation, { label: string; help: string }>;

export function RecordRequests({
  collection,
  onClose,
}: {
  collection: Collection;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [operation, setOperation] = useState<RuleOperation>("list");
  const command = recordRequestCurl(
    window.location.origin,
    collection,
    operation,
  );
  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="drawer"
      aria-labelledby="record-requests-heading"
      onClose={onClose}
    >
      <header className="drawer-header">
        <div>
          <p>{collection.name}</p>
          <h2 id="record-requests-heading">API requests</h2>
        </div>
        <button type="button" onClick={() => dialog.current?.close()}>
          Close
        </button>
      </header>
      <nav className="drawer-tabs" aria-label="Record operations">
        {ruleOperations.map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={operation === name}
            onClick={() => setOperation(name)}
          >
            {requestExamples[name].label}
          </button>
        ))}
      </nav>
      <div className="drawer-body record-requests-body">
        <p className="field-help">{requestExamples[operation].help}</p>
        <p className="field-help">
          Replace <code>YOUR_TOKEN</code>, any record IDs, and example values
          before running the request in a shell. The collection's API rules
          determine which requests are allowed. Omit the Authorization header
          for requests allowed without sign-in.
        </p>
        {command === null ? (
          <p className="notice">
            This collection has no writable fields to update.
          </p>
        ) : (
          <RequestSnippet key={operation} command={command} />
        )}
      </div>
    </dialog>
  );
}

function RequestSnippet({ command }: { command: string }) {
  const [status, setStatus] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setStatus("Copied.");
    } catch {
      setStatus("Could not copy. Select and copy the example instead.");
    }
  }

  return (
    <>
      <pre className="record-request-code">
        <code>{command}</code>
      </pre>
      <div className="record-request-actions">
        <button type="button" onClick={copy}>
          Copy cURL
        </button>
        <small role="status">{status}</small>
      </div>
    </>
  );
}
