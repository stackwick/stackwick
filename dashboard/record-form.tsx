import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import {
  type Collection,
  type CollectionField,
  type RecordInput as RecordFields,
  type RecordValue,
  StackwickApiError,
  type StackwickClient,
  type StackwickRecord,
} from "./api";

type Draft = Partial<Record<string, string | null>>;

function editableFields(collection: Collection, creating: boolean) {
  // Session principals are set at creation, and the verifier and creation
  // time are server-managed on both create and update.
  const session = collection.name === "__sessions";
  const fixedSessionFields = session
    ? new Set(["collection_name", "record_id"])
    : null;
  return collection.fields.filter(
    ({ name, generated }) =>
      name !== "id" &&
      !generated &&
      !(collection.kind === "auth" && name === "password_verifier") &&
      name !== "token_verifier" &&
      !(session && name === "created_at") &&
      (creating || !fixedSessionFields?.has(name)),
  );
}

function initialValue(field: CollectionField, record: StackwickRecord | null) {
  if (!record || field.hidden || !Object.hasOwn(record, field.name))
    return undefined;
  const value = record[field.name];
  return value === null ? null : String(value);
}

function isCredential(collection: Collection, field: CollectionField) {
  return (
    collection.kind === "auth" &&
    (field.name === "email" || field.name === "password")
  );
}

export function RecordForm({
  collection,
  record,
  api,
  onSaved,
  onCancel,
  onPending,
}: {
  collection: Collection;
  record: StackwickRecord | null;
  api: StackwickClient;
  onSaved: (record: StackwickRecord) => void;
  onCancel: () => void;
  onPending: (pending: boolean) => void;
}) {
  const [draft, setDraft] = useState<Draft>({});
  const [numberErrors, setNumberErrors] = useState<string[]>([]);
  const fields = editableFields(collection, !record);
  const fieldNames = new Set(fields.map(({ name }) => name));
  const drafted = (name: string) =>
    Object.hasOwn(draft, name) ? draft[name] : undefined;
  const save = useMutation({
    gcTime: 0,
    mutationFn: (body: RecordFields) =>
      record
        ? api.updateRecord(collection.name, record.id, body)
        : api.createRecord(collection.name, body),
  });
  const failure =
    save.error instanceof StackwickApiError ? save.error : undefined;
  const issues =
    failure?.messages.map((message, position) => ({
      message,
      field: failure.details?.[position]?.field,
    })) ??
    (save.error ? [{ message: save.error.message, field: undefined }] : []);
  const summary = issues.filter(
    ({ field }) => !field || !fieldNames.has(field),
  );

  function setValue(name: string, value: string | null | undefined) {
    save.reset();
    setNumberErrors((errors) => errors.filter((field) => field !== name));
    setDraft((previous) => ({ ...previous, [name]: value }));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const invalid: string[] = [];
    const values = fields.flatMap((field): [string, RecordValue][] => {
      const { name, type } = field;
      const value = drafted(name);
      if (value === undefined || value === initialValue(field, record))
        return [];
      if (isCredential(collection, field) && value === "") return [];
      if (value === null) return [[name, null]];
      if (type === "boolean") return value ? [[name, value === "true"]] : [];
      if (type !== "integer" && type !== "real") return [[name, value]];
      const number = Number(value);
      if (
        value === "" ||
        !Number.isFinite(number) ||
        (type === "integer" && !Number.isSafeInteger(number))
      ) {
        invalid.push(name);
        return [];
      }
      return [[name, number]];
    });
    setNumberErrors(invalid);
    if (invalid.length || (record && !values.length)) return;
    onPending(true);
    try {
      const saved = await save.mutateAsync(Object.fromEntries(values));
      onSaved(saved);
    } catch {
      // The mutation retains the error and the form retains the draft.
    } finally {
      onPending(false);
    }
  }

  const changed = fields.some((field) => {
    const value = drafted(field.name);
    return (
      value !== undefined &&
      value !== initialValue(field, record) &&
      !(
        value === "" &&
        (isCredential(collection, field) || field.type === "boolean")
      )
    );
  });

  return (
    <form className="record-form" onSubmit={submit}>
      <fieldset disabled={save.isPending}>
        {summary.length > 0 && (
          <ul className="errors" role="alert">
            {Array.from(
              new Set(summary.map(({ message }) => message)),
              (message) => (
                <li key={message}>{message}</li>
              ),
            )}
          </ul>
        )}
        {fields.length === 0 ? (
          <p className="muted">
            {record
              ? "No editable fields."
              : "This collection only has managed fields."}
          </p>
        ) : (
          <div className="record-fields">
            {fields.map((field) => {
              const initial = initialValue(field, record);
              const credential = isCredential(collection, field);
              const changedValue = drafted(field.name);
              const value = changedValue === undefined ? initial : changedValue;
              const messages = issues
                .filter(({ field: name }) => name === field.name)
                .map(({ message }) => message);
              if (numberErrors.includes(field.name)) {
                messages.push(
                  field.type === "integer"
                    ? "Enter a safe whole number."
                    : "Enter a finite number.",
                );
              }
              return (
                <RecordInput
                  key={field.name}
                  field={field}
                  credential={credential}
                  creating={!record}
                  value={value}
                  messages={messages}
                  onChange={(next) => setValue(field.name, next)}
                  onReset={
                    changedValue !== undefined
                      ? () => setValue(field.name, undefined)
                      : undefined
                  }
                />
              );
            })}
          </div>
        )}
      </fieldset>
      <footer className="drawer-actions">
        <button type="button" disabled={save.isPending} onClick={onCancel}>
          Cancel
        </button>
        <button
          type="submit"
          className="primary"
          disabled={(Boolean(record) && !changed) || save.isPending}
        >
          {save.isPending
            ? "Saving…"
            : record
              ? "Save changes"
              : "Create record"}
        </button>
      </footer>
    </form>
  );
}

function RecordInput({
  field,
  credential,
  creating,
  value,
  messages,
  onChange,
  onReset,
}: {
  field: CollectionField;
  credential: boolean;
  creating: boolean;
  value: string | null | undefined;
  messages: string[];
  onChange: (value: string | null | undefined) => void;
  onReset?: () => void;
}) {
  const { name, type, required, hidden, description, target } = field;
  const id = `record-field-${name}`;
  const help = [
    description,
    target && `Record ID from ${target}.`,
    type === "timestamp" &&
      "Enter a UTC ISO timestamp, for example 2026-12-25T10:15:00.000Z.",
    !creating &&
      hidden &&
      "The current value is private. Leave untouched to keep it.",
    creating &&
      field.default !== undefined &&
      `Default if omitted: ${JSON.stringify(field.default)}.`,
    creating && required && field.default === undefined && "Required.",
  ]
    .filter(Boolean)
    .join(" ");
  const input = {
    id,
    "aria-describedby":
      [help && `${id}-help`, messages.length > 0 && `${id}-errors`]
        .filter(Boolean)
        .join(" ") || undefined,
    "aria-invalid": messages.length > 0 || undefined,
    disabled: value === null,
    value: value ?? "",
  };
  const options =
    (!required && !credential) ||
    ((creating || hidden) &&
      type === "text" &&
      !credential &&
      value === undefined) ||
    Boolean(onReset);
  return (
    <div className="record-input">
      <div className="field">
        <label htmlFor={id}>
          <span className="field-label-main">
            {name}
            {required && (
              <span className="required-mark" aria-hidden="true">
                *
              </span>
            )}
          </span>
          <span className="field-meta">{type}</span>
        </label>
        {type === "boolean" ? (
          <select {...input} onChange={(event) => onChange(event.target.value)}>
            <option value="">—</option>
            <option value="true">True</option>
            <option value="false">False</option>
          </select>
        ) : type === "text" && !credential ? (
          <textarea
            {...input}
            rows={2}
            onChange={(event) => onChange(event.target.value)}
          />
        ) : (
          <input
            {...input}
            type={
              credential
                ? name
                : type === "relation" || type === "timestamp"
                  ? "text"
                  : "number"
            }
            autoComplete={
              name === "password" && credential ? "new-password" : "off"
            }
            step={type === "integer" ? 1 : "any"}
            onChange={(event) => onChange(event.target.value)}
          />
        )}
      </div>
      {help && (
        <p id={`${id}-help`} className="field-help">
          {help}
        </p>
      )}
      {options && (
        <div className="field-options">
          {!required && !credential && (
            <label>
              <input
                type="checkbox"
                aria-label={`Set ${name} to null`}
                checked={value === null}
                onChange={(event) => onChange(event.target.checked ? null : "")}
              />
              Set to null
            </label>
          )}
          {(creating || hidden) &&
            type === "text" &&
            !credential &&
            value === undefined && (
              <button type="button" onClick={() => onChange("")}>
                Set empty string
              </button>
            )}
          {onReset && (
            <button type="button" onClick={onReset}>
              {creating ? "Omit field" : "Leave unchanged"}
            </button>
          )}
        </div>
      )}
      {messages.length > 0 && (
        <ul id={`${id}-errors`} role="alert" className="errors">
          {Array.from(new Set(messages), (message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
