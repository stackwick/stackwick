import { type FormEvent, useId, useState } from "react";
import type { CollectionField, ListRecordsOptions, RecordValue } from "./api";

export type RecordBrowseOptions = Pick<ListRecordsOptions, "filter" | "sort">;

export function RecordBrowseControls({
  fields,
  options,
  onApply,
}: {
  fields: readonly CollectionField[];
  options: RecordBrowseOptions;
  onApply: (options: RecordBrowseOptions) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [filterField, setFilterField] = useState("");
  const [text, setText] = useState("");
  const [matchNull, setMatchNull] = useState(false);
  const [sortField, setSortField] = useState("");
  const [direction, setDirection] = useState<"asc" | "desc">("asc");
  const [error, setError] = useState("");
  const selected = fields.find(({ name }) => name === filterField);
  const selectedSort = fields.find(({ name }) => name === sortField);
  const numeric = selected?.type === "real" || selected?.type === "integer";

  function toggle() {
    if (!open) {
      setFilterField(options.filter?.field ?? "");
      setText(String(options.filter?.value ?? ""));
      setMatchNull(options.filter?.value === null);
      setSortField(options.sort?.field ?? "");
      setDirection(options.sort?.direction ?? "asc");
      setError("");
    }
    setOpen(!open);
  }

  function changeFilterField(name: string) {
    setFilterField(name);
    setText(
      fields.find((field) => field.name === name)?.type === "boolean"
        ? "true"
        : "",
    );
    setMatchNull(false);
    setError("");
  }

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next: RecordBrowseOptions = {};
    if (selected) {
      let value: RecordValue = text;
      if (matchNull && !selected.required) value = null;
      else if (selected.type === "boolean") value = text === "true";
      else if (numeric) {
        const number = Number(text);
        if (
          !text ||
          !Number.isFinite(number) ||
          (selected.type === "integer" && !Number.isSafeInteger(number))
        ) {
          setError(
            selected.type === "integer"
              ? "Enter a safe whole number."
              : "Enter a finite number.",
          );
          return;
        }
        value = number;
      }
      next.filter = { field: selected.name, value };
    }
    if (selectedSort) next.sort = { field: selectedSort.name, direction };
    setError("");
    onApply(next);
  }

  return (
    <section className="record-browse" aria-label="Record browsing options">
      <div className="record-browse-actions">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-fields`}
          onClick={toggle}
        >
          Filter &amp; sort
        </button>
        {options.filter && (
          <>
            <span className="badge">
              Filter: {options.filter.field} ={" "}
              {JSON.stringify(options.filter.value)}
            </span>
            <button
              type="button"
              onClick={() => {
                changeFilterField("");
                onApply({ sort: options.sort });
              }}
            >
              Clear filter
            </button>
          </>
        )}
        {options.sort && (
          <span className="badge">
            Sort: {options.sort.field}{" "}
            {options.sort.direction === "desc" ? "↓" : "↑"}
          </span>
        )}
      </div>
      <form id={`${id}-fields`} hidden={!open} onSubmit={apply}>
        <div className="field">
          <label htmlFor={`${id}-filter`}>Filter field</label>
          <select
            id={`${id}-filter`}
            value={selected?.name ?? ""}
            onChange={(event) => changeFilterField(event.target.value)}
          >
            <option value="">No filter</option>
            {fields.map(({ name }) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
        {selected && (
          <div className="field">
            <label htmlFor={`${id}-value`}>Exact value</label>
            {selected.type === "boolean" ? (
              <select
                id={`${id}-value`}
                value={text}
                disabled={matchNull}
                onChange={(event) => setText(event.target.value)}
              >
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            ) : (
              <input
                id={`${id}-value`}
                type={numeric ? "number" : "text"}
                step={selected.type === "real" ? "any" : undefined}
                required={
                  numeric ||
                  selected.type === "relation" ||
                  selected.type === "timestamp"
                }
                placeholder={
                  selected.type === "timestamp"
                    ? "2026-12-25T10:15:00.000Z"
                    : undefined
                }
                value={text}
                disabled={matchNull}
                onChange={(event) => {
                  setText(event.target.value);
                  setError("");
                }}
              />
            )}
            {!selected.required && (
              <label className="check-caption">
                <input
                  type="checkbox"
                  checked={matchNull}
                  onChange={(event) => {
                    setMatchNull(event.target.checked);
                    setError("");
                  }}
                />
                Match null
              </label>
            )}
          </div>
        )}
        <div className="field">
          <label htmlFor={`${id}-sort`}>Sort field</label>
          <select
            id={`${id}-sort`}
            value={selectedSort?.name ?? ""}
            onChange={(event) => setSortField(event.target.value)}
          >
            <option value="">Default order</option>
            {fields.map(({ name }) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
        {selectedSort && (
          <div className="field">
            <label htmlFor={`${id}-direction`}>Direction</label>
            <select
              id={`${id}-direction`}
              value={direction}
              onChange={(event) =>
                setDirection(event.target.value === "desc" ? "desc" : "asc")
              }
            >
              <option value="asc">Ascending</option>
              <option value="desc">Descending</option>
            </select>
          </div>
        )}
        <button type="submit" className="primary">
          Apply
        </button>
        {error && (
          <p className="errors" role="alert">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}
