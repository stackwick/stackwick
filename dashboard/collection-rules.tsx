import {
  type Collection,
  type CollectionRules,
  type RuleOperation,
  ruleOperations,
} from "./api";
import type { RuleCollection } from "./rule-completions";
import { RuleSourceInput } from "./rule-source-input";
import { IssueList, type SchemaIssue } from "./schema-fields";

const operationLabels: Record<RuleOperation, string> = {
  list: "List",
  view: "View",
  create: "Create",
  update: "Update",
  delete: "Delete",
};

const operationHelp: Record<RuleOperation, string> = {
  list: "Filters which records appear in the list and its total. Opening one record through the API uses the View rule.",
  view: "Controls whether a caller can fetch one record by ID or link to it as a relation.",
  create:
    "Controls whether a caller can create a record. Use @new for the proposed values.",
  update:
    "Controls changes to an existing record. Use @record for current values and @new for proposed values.",
  delete: "Controls whether a caller can delete an existing record.",
};

function describeRule(source: string) {
  const text = source.trim();
  if (!text) return "Admins only · unset";
  if (text === "false") return "Admins only · explicit deny";
  if (text === "true") return "Public · includes anonymous callers";
  if (/^@auth\s*\.\s*is_admin\s*=\s*true$/.test(text))
    return "Admins only · requires a live superuser session";
  const collection =
    /^@auth\s*\.\s*collection\s*=\s*"([a-z_][a-z0-9_]*)"$/.exec(text)?.[1];
  if (collection === "__admins")
    return "Admins only · requires a live __admins session";
  if (collection) return `Requires a sign-in to ${collection}`;
  return "Conditional · matches only when the expression is true";
}

export function CollectionRulesEditor({
  rules,
  issues,
  target,
  catalog,
  onChange,
}: {
  rules: CollectionRules;
  issues: SchemaIssue[];
  target: RuleCollection;
  catalog: readonly Collection[];
  onChange?: (operation: RuleOperation, source: string) => void;
}) {
  return (
    <section className="schema-group" aria-label="API rules">
      <p className="field-help">
        Superusers bypass application rules. Leave a rule blank to keep the
        operation admin-only, or use <code>false</code> to deny other callers
        explicitly. <code>true</code> allows everyone, including anonymous
        callers.
      </p>
      {onChange && (
        <p className="field-help">
          Type <code>@auth.</code>, <code>@request.</code>,{" "}
          <code>@record.</code>, or <code>exists(</code> for suggestions. Use ↑
          or ↓ to select an option and Enter to insert it. Rules take effect
          when you save changes.
        </p>
      )}
      {ruleOperations.map((operation) => {
        const source = rules[operation] ?? "";
        const errors = issues.filter(
          ({ field }) => field === `rules.${operation}`,
        );
        const id = `rule-${operation}`;
        return (
          <fieldset
            className="rule-card"
            key={operation}
            aria-label={`${operationLabels[operation]} rule editor`}
          >
            <div className="rule-heading">
              <label htmlFor={id}>{operationLabels[operation]} rule</label>
              <div className="rule-actions">
                <span className="rule-status" id={`${id}-state`}>
                  {describeRule(source)}
                </span>
                {onChange && (
                  <button
                    type="button"
                    disabled={!source.trim()}
                    onClick={() => onChange(operation, "")}
                  >
                    Admins only
                  </button>
                )}
              </div>
            </div>
            <p className="field-help" id={`${id}-help`}>
              {operationHelp[operation]}
            </p>
            <RuleSourceInput
              id={id}
              source={source}
              operation={operation}
              target={target}
              catalog={catalog}
              invalid={errors.length > 0}
              describedBy={`${id}-help ${id}-state${errors.length ? ` ${id}-issues` : ""}`}
              onChange={onChange && ((source) => onChange(operation, source))}
            />
            {errors.length > 0 && (
              <div id={`${id}-issues`}>
                <IssueList
                  issues={errors.map((issue) => ({
                    ...issue,
                    message:
                      issue.offset === undefined
                        ? issue.message
                        : `${issue.message} (character ${issue.offset + 1})`,
                  }))}
                />
              </div>
            )}
          </fieldset>
        );
      })}
    </section>
  );
}
