import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import {
  type Collection,
  type CollectionApply,
  type CollectionRules,
  type RecordValue,
  ruleOperations,
  StackwickApiError,
  type StackwickClient,
  type UpdateCollectionInput,
} from "./api";
import { CollectionRulesEditor } from "./collection-rules";
import { RulePreviewPanel } from "./rule-preview";
import { serializeChecks } from "./schema-checks";
import {
  type FieldDraft,
  fieldDraft,
  type IndexDraft,
  IssueList,
  indexDraft,
  indexFields,
  SchemaField,
  SchemaIndex,
  type SchemaIssue,
} from "./schema-fields";

export function CollectionSettings({
  collection,
  revision,
  catalog,
  api,
  onClose,
  onApplied,
}: {
  collection: Collection | null;
  revision: string;
  catalog: readonly Collection[];
  api: StackwickClient;
  onClose: () => void;
  onApplied: (result: CollectionApply) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(collection?.name ?? "");
  const [kind, setKind] = useState<Collection["kind"]>(
    collection?.kind ?? "base",
  );
  const [fields, setFields] = useState(
    () => collection?.fields.map(fieldDraft) ?? [],
  );
  const [indexes, setIndexes] = useState(
    () => collection?.indexes.map(indexDraft) ?? [],
  );
  const [inputIssues, setInputIssues] = useState<SchemaIssue[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [showRules, setShowRules] = useState(false);
  const [rules, setRules] = useState<CollectionRules>(collection?.rules ?? {});
  const removed =
    collection?.fields.filter(
      (field) =>
        !fields.some((row) => row.existing && row.field.name === field.name),
    ) ?? [];
  const removedIndexes =
    collection?.indexes.filter(
      (index) =>
        !indexes.some((row) => row.existing && row.name === index.name),
    ) ?? [];
  const readOnly = collection?.isSystem ?? false;
  const targets = catalog
    .filter(({ isSystem }) => !isSystem)
    .map(({ name }) => name);
  const availableTargets =
    name && !targets.includes(name) ? [...targets, name] : targets;
  const ruleTarget = {
    name,
    kind,
    fields: fields.map(({ field }) => field),
    isSystem: readOnly,
  };
  const ruleCatalog = catalog.map((entry) =>
    entry.name === name ? { ...entry, ...ruleTarget } : entry,
  );

  const save = useMutation({
    gcTime: 0,
    mutationFn: ({ rules, ...input }: UpdateCollectionInput) =>
      collection
        ? api.updateCollection(collection.name, { ...input, rules })
        : api.createCollection({ ...input, name, kind }),
    onSuccess(result) {
      onApplied(result);
      dialog.current?.close();
    },
    onError(error) {
      if (!(error instanceof StackwickApiError)) return;
      const first = error.details?.[0]?.field;
      if (first?.startsWith("rules.")) setShowRules(true);
      if (first?.startsWith("fields.") || first?.startsWith("indexes."))
        setShowRules(false);
    },
  });
  const failure =
    save.error instanceof StackwickApiError ? save.error : undefined;
  const serverIssues: SchemaIssue[] =
    failure?.messages.map((message, index) => ({
      message,
      field: failure.details?.[index]?.field,
      offset: failure.details?.[index]?.offset,
    })) ?? (save.error ? [{ message: save.error.message }] : []);
  const issues = [...inputIssues, ...serverIssues];
  const issuesAt = (path: string) =>
    issues.filter(
      ({ field }) => field === path || field?.startsWith(`${path}.`),
    );
  const summary = issues.filter(
    ({ field }) =>
      !field ||
      (!/^(?:fields|indexes)\.\d+(?:\.|$)/.test(field) &&
        !field.startsWith("rules.")),
  );

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  function resetIssues() {
    setInputIssues([]);
    save.reset();
  }

  function setField(row: FieldDraft) {
    resetIssues();
    setFields((previous) =>
      previous.map((field) => (field.key === row.key ? row : field)),
    );
  }

  function removeField(row: FieldDraft) {
    resetIssues();
    setConfirmed(false);
    setFields((previous) => previous.filter(({ key }) => key !== row.key));
    if (row.field.name)
      setIndexes((previous) =>
        previous.filter(
          (index) => !indexFields(index).includes(row.field.name),
        ),
      );
  }

  function setIndex(row: IndexDraft) {
    resetIssues();
    setIndexes((previous) =>
      previous.map((index) => (index.key === row.key ? row : index)),
    );
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly || save.isPending || (removed.length > 0 && !confirmed))
      return;
    const invalid: SchemaIssue[] = [];
    const parseAttribute = (
      text: string,
      path: string,
      label: string,
    ): RecordValue | undefined => {
      if (!text.trim()) return undefined;
      try {
        return JSON.parse(text);
      } catch {
        invalid.push({ field: path, message: `${label} must be valid JSON.` });
        return undefined;
      }
    };
    const nextFields = fields.map((row, index) => ({
      ...row.field,
      default: parseAttribute(
        row.defaultText,
        `fields.${index}.default`,
        "Default",
      ),
      checks: serializeChecks(row.field.type, row.checks, (message) =>
        invalid.push({ field: `fields.${index}.checks`, message }),
      ),
    }));
    setInputIssues(invalid);
    if (invalid.length) {
      setShowRules(false);
      return;
    }
    const ruleChanges = Object.fromEntries(
      ruleOperations.flatMap((operation) => {
        const changed = rules[operation];
        const source = changed?.trim() ? changed : null;
        return (collection?.rules?.[operation] ?? null) === source
          ? []
          : [[operation, source]];
      }),
    );
    save.mutate({
      id: crypto.randomUUID(),
      parentRevision: revision,
      fields: nextFields,
      indexes: indexes.map((index) => ({
        name: index.name,
        fields: indexFields(index),
        unique: index.unique,
      })),
      ...(Object.keys(ruleChanges).length > 0 && { rules: ruleChanges }),
    });
  }

  return (
    <dialog
      ref={dialog}
      className="drawer collection-drawer"
      aria-labelledby="collection-heading"
      onClose={onClose}
      onCancel={(event) => {
        if (save.isPending) event.preventDefault();
      }}
    >
      <header className="drawer-header">
        <div>
          {collection && <p>Collection</p>}
          <h2 id="collection-heading">
            {collection ? "Collection settings" : "New collection"}
          </h2>
        </div>
        <button
          type="button"
          disabled={save.isPending}
          onClick={() => dialog.current?.close()}
        >
          Close
        </button>
      </header>
      {collection && (
        <nav className="drawer-tabs" aria-label="Collection settings sections">
          <button
            type="button"
            aria-pressed={!showRules}
            onClick={() => setShowRules(false)}
          >
            Fields
          </button>
          <button
            type="button"
            aria-pressed={showRules}
            onClick={() => setShowRules(true)}
          >
            API rules
          </button>
        </nav>
      )}
      {readOnly ? (
        <div className="drawer-body schema-readonly">
          <p className="field-help">
            System collection settings are read-only.
          </p>
          {showRules ? (
            <CollectionRulesEditor
              rules={rules}
              issues={[]}
              target={ruleTarget}
              catalog={ruleCatalog}
            />
          ) : (
            <>
              <section className="readonly-section">
                <h3>Fields</h3>
                <table aria-label="Fields">
                  <thead>
                    <tr>
                      <th scope="col">Name</th>
                      <th scope="col">Type</th>
                      <th scope="col">Attributes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fields.map(({ field }) => (
                      <tr key={field.name}>
                        <td>
                          <code>{field.name}</code>
                        </td>
                        <td>{field.type}</td>
                        <td>
                          {[
                            field.required ? "Required" : "Nullable",
                            field.hidden && "Hidden",
                            field.generated,
                            field.checks && JSON.stringify(field.checks),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
              <section className="readonly-section">
                <h3>Indexes</h3>
                {indexes.length ? (
                  <ul>
                    {indexes.map((index) => (
                      <li key={index.key}>
                        <code>{index.name}</code> ({index.fieldsText})
                        {index.unique ? " · Unique" : ""}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="field-help">No managed indexes.</p>
                )}
              </section>
            </>
          )}
        </div>
      ) : (
        <form className="record-form schema-form" onSubmit={submit}>
          <fieldset disabled={save.isPending}>
            <IssueList issues={summary} />
            {save.error instanceof StackwickApiError &&
              save.error.status === 409 && (
                <p className="field-help">
                  If the schema changed, close this drawer, refresh the
                  collections, and review the current definitions before saving
                  again.
                </p>
              )}
            {showRules && collection && (
              <RulePreviewPanel
                api={api}
                collection={collection.name}
                revision={revision}
                catalog={catalog}
                rules={rules}
              />
            )}
            {showRules && (
              <CollectionRulesEditor
                rules={rules}
                issues={issues}
                target={ruleTarget}
                catalog={ruleCatalog}
                onChange={(operation, source) => {
                  resetIssues();
                  setRules((previous) => ({
                    ...previous,
                    [operation]: source,
                  }));
                }}
              />
            )}
            <div className="schema-tab-panel" hidden={showRules}>
              <section className="schema-group" aria-label="Collection">
                <h3>Collection</h3>
                <div className="schema-grid">
                  <div className="field">
                    <label htmlFor="collection-name">Name</label>
                    <input
                      id="collection-name"
                      required
                      value={name}
                      readOnly={Boolean(collection)}
                      onChange={(event) => {
                        resetIssues();
                        setName(event.target.value);
                      }}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="collection-kind">Kind</label>
                    <select
                      id="collection-kind"
                      aria-label="Collection kind"
                      value={kind}
                      disabled={Boolean(collection)}
                      onChange={(event) => {
                        resetIssues();
                        setKind(event.target.value as Collection["kind"]);
                      }}
                    >
                      <option value="base">Base</option>
                      <option value="auth">Auth</option>
                    </select>
                  </div>
                </div>
              </section>
              <section className="schema-group" aria-label="Fields">
                <h3>Fields</h3>
                {!collection && (
                  <p className="field-help">
                    The server adds managed fields when you create the
                    collection.
                  </p>
                )}
                {fields.map((row, index) => (
                  <SchemaField
                    key={row.key}
                    row={row}
                    kind={kind}
                    targets={availableTargets}
                    creating={!collection}
                    issues={issuesAt(`fields.${index}`)}
                    onChange={setField}
                    onRemove={() => removeField(row)}
                  />
                ))}
                <button
                  type="button"
                  className="add-secondary"
                  onClick={() => {
                    resetIssues();
                    setFields((previous) => [...previous, fieldDraft()]);
                  }}
                >
                  New field
                </button>
              </section>
              <section className="schema-group" aria-label="Indexes">
                <h3>Indexes</h3>
                {indexes.map((row, index) => (
                  <SchemaIndex
                    key={row.key}
                    row={row}
                    issues={issuesAt(`indexes.${index}`)}
                    onChange={setIndex}
                    onRemove={() => {
                      resetIssues();
                      setIndexes((previous) =>
                        previous.filter(({ key }) => key !== row.key),
                      );
                    }}
                  />
                ))}
                <button
                  type="button"
                  className="add-secondary"
                  onClick={() => {
                    resetIssues();
                    setIndexes((previous) => [...previous, indexDraft()]);
                  }}
                >
                  New index
                </button>
              </section>
            </div>
            {removed.length > 0 && (
              <div className="schema-warning">
                <p>
                  Saving permanently removes the stored values for{" "}
                  <strong>{removed.map(({ name }) => name).join(", ")}</strong>.
                </p>
                {removedIndexes.length > 0 && (
                  <p>
                    Dependent indexes will be removed:{" "}
                    {removedIndexes.map(({ name }) => name).join(", ")}.
                  </p>
                )}
                <label className="inline-check">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(event) => setConfirmed(event.target.checked)}
                  />{" "}
                  Confirm field removal
                </label>
              </div>
            )}
          </fieldset>
          <footer className="drawer-actions">
            <button
              type="button"
              disabled={save.isPending}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="primary"
              disabled={save.isPending || (removed.length > 0 && !confirmed)}
            >
              {save.isPending
                ? "Saving…"
                : collection
                  ? "Save changes"
                  : "Create collection"}
            </button>
          </footer>
        </form>
      )}
    </dialog>
  );
}
