import {
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { RuleOperation } from "./api";
import {
  completeRule,
  type RuleCollection,
  type RuleSuggestion,
} from "./rule-completions";

export function RuleSourceInput({
  id,
  source,
  operation,
  target,
  catalog,
  describedBy,
  invalid,
  onChange,
}: {
  id: string;
  source: string;
  operation: RuleOperation;
  target: RuleCollection;
  catalog: readonly RuleCollection[];
  describedBy: string;
  invalid: boolean;
  onChange?: (source: string) => void;
}) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [active, setActive] = useState(-1);
  const [dismissed, setDismissed] = useState(false);
  const activeOption = useRef<HTMLButtonElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const listId = `${id}-suggestions`;
  const completion =
    onChange && !dismissed && cursor !== null
      ? completeRule(source, cursor, operation, target, catalog)
      : undefined;

  useEffect(() => {
    if (active >= 0) activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [active]);

  useLayoutEffect(() => {
    const input = textarea.current;
    const next = pendingCaret.current;
    if (input && input.value === source && next !== null) {
      pendingCaret.current = null;
      input.setSelectionRange(next, next);
    }
  }, [source]);

  function readCaret(input: HTMLTextAreaElement) {
    const next =
      input.selectionStart === input.selectionEnd ? input.selectionStart : null;
    if (next === cursor) return;
    setCursor(next);
    setDismissed(false);
    setActive(-1);
  }

  function insert(suggestion: RuleSuggestion) {
    if (!completion || !onChange) return;
    const { from, to } = completion;
    const next = from + suggestion.text.length;
    const nextSource =
      source.slice(0, from) + suggestion.text + source.slice(to);
    textarea.current?.focus();
    if (nextSource === source) textarea.current?.setSelectionRange(next, next);
    else {
      pendingCaret.current = next;
      onChange(nextSource);
    }
    setCursor(next);
    setActive(-1);
    setDismissed(
      !suggestion.text.endsWith(".") && !suggestion.text.endsWith("["),
    );
  }

  function navigate(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      !completion ||
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    const { items } = completion;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActive((active + 1) % items.length);
        break;
      case "ArrowUp":
        event.preventDefault();
        setActive(active <= 0 ? items.length - 1 : active - 1);
        break;
      case "Enter":
      case "Tab":
        if (active >= 0 && items[active] && !event.shiftKey) {
          event.preventDefault();
          insert(items[active]);
        }
        break;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        setDismissed(true);
        setActive(-1);
        break;
    }
  }

  return (
    <div className="rule-completion-host">
      <textarea
        id={id}
        ref={textarea}
        className="rule-source"
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        rows={3}
        readOnly={!onChange}
        aria-autocomplete={onChange ? "list" : undefined}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        aria-controls={completion ? listId : undefined}
        aria-activedescendant={
          completion?.items[active] ? `${listId}-${active}` : undefined
        }
        value={source}
        onFocus={(event) => readCaret(event.currentTarget)}
        onSelect={(event) => readCaret(event.currentTarget)}
        onBlur={() => {
          setCursor(null);
          setActive(-1);
          setDismissed(false);
        }}
        onKeyDown={navigate}
        onChange={(event) => {
          readCaret(event.currentTarget);
          setDismissed(false);
          setActive(-1);
          onChange?.(event.target.value);
        }}
      />
      {completion && (
        <div
          className="rule-suggestions"
          id={listId}
          role="listbox"
          aria-label="Rule suggestions"
        >
          {completion.items.map((item, index) => (
            <button
              key={item.label}
              id={`${listId}-${index}`}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={active === index}
              ref={active === index ? activeOption : undefined}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => insert(item)}
            >
              <code>{item.label}</code>
              <small>{item.detail}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
