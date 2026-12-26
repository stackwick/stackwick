import type { Collection, RuleOperation } from "./api";
import { isCredential, writableRecordFields } from "./record-fields.ts";

export interface RuleSuggestion {
  label: string;
  text: string;
  detail: string;
}

export interface RuleCompletion {
  from: number;
  to: number;
  items: RuleSuggestion[];
}

export type RuleCollection = Pick<
  Collection,
  "name" | "kind" | "fields" | "isSystem"
>;

const authFields = [
  ["id", "Caller’s account ID"],
  ["collection", "Caller’s auth collection name"],
  ["is_admin", "True for a live superuser session"],
] as const;

function openCalls(code: string) {
  const frames: {
    name?: "exists" | "empty";
    from: number;
    lookup?: string;
  }[] = [];
  for (const { 0: text, index } of code.matchAll(
    /\b(?:exists|empty)\s*\(|[(),]/g,
  )) {
    if (text === ")") frames.pop();
    else if (text === ",") {
      const frame = frames.at(-1);
      if (frame?.name === "exists" && frame.lookup === undefined)
        frame.lookup = code.slice(frame.from, index).trim();
    } else {
      frames.push({
        from: index + text.length,
        name:
          text === "("
            ? undefined
            : text.startsWith("exists")
              ? "exists"
              : "empty",
      });
    }
  }
  return frames;
}

function collectionFields(collection: RuleCollection, visibleOnly: boolean) {
  return collection.fields.filter(
    ({ name, hidden }) =>
      (!visibleOnly || !hidden) &&
      !(
        collection.kind === "auth" &&
        ["email", "password", "password_verifier"].includes(name)
      ),
  );
}

export function completeRule(
  source: string,
  cursor: number,
  operation: RuleOperation,
  target: RuleCollection,
  catalog: readonly RuleCollection[],
): RuleCompletion | undefined {
  const before = source.slice(0, cursor);
  const after = source.slice(cursor);
  let openQuote = -1;
  // Mask strings so parentheses and field-looking text within them are not scopes.
  const code = before.replace(
    /"(?:\\[\s\S]|[^"\\])*(?:(")|\\?$)/g,
    (text, closed, offset) => {
      if (!closed) openQuote = offset;
      return " ".repeat(text.length);
    },
  );
  const suffix = after.match(/^[a-z0-9_]*/)?.[0].length ?? 0;
  const wordEnd = cursor + suffix;

  function finish(from: number, items: RuleSuggestion[], to = wordEnd) {
    return items.length ? { from, to, items } : undefined;
  }

  const collectionComparison = (
    openQuote < 0 ? before : before.slice(0, openQuote)
  ).match(/@auth\s*\.\s*collection\s*(?:!=|=)\s*([a-z0-9_]*)$/);
  if (collectionComparison) {
    const partial =
      openQuote < 0 ? collectionComparison[1] : before.slice(openQuote + 1);
    const quotedSuffix = openQuote < 0 && after.match(/^"[a-z0-9_]*"?/);
    const to = quotedSuffix
      ? cursor + quotedSuffix[0].length
      : wordEnd + Number(after[suffix] === '"');
    return finish(
      openQuote < 0 ? cursor - partial.length : openQuote,
      catalog
        .filter(({ name, kind }) => kind === "auth" && name.startsWith(partial))
        .map(({ name }) => ({
          label: name,
          text: JSON.stringify(name),
          detail: "Auth collection",
        })),
      to,
    );
  }
  const queryPrefix = openQuote < 0 ? before : before.slice(0, openQuote);
  if (
    operation === "list" &&
    /(?<![a-z0-9_@.])@request\s*\.\s*query\s*\[\s*$/.test(queryPrefix)
  ) {
    const partial = openQuote < 0 ? "" : before.slice(openQuote + 1);
    const suffixLength = after.match(/^[a-zA-Z0-9_]*"?\s*\]?/)?.[0].length ?? 0;
    return finish(
      openQuote < 0 ? cursor : openQuote,
      ["page", "perPage"]
        .filter((name) => name.startsWith(partial))
        .map((name) => ({
          label: `@request.query["${name}"]`,
          text: `"${name}"]`,
          detail: "Raw pagination query value",
        })),
      cursor + suffixLength,
    );
  }
  if (openQuote >= 0) return undefined;

  const write = operation === "create" || operation === "update";
  const hasId = operation !== "create" && operation !== "list";
  const requestGroup = code.match(
    /(?<![a-z0-9_@.])@request\s*\.\s*(params|body)\s*\.\s*([a-z0-9_]*)$/,
  );
  if (requestGroup) {
    const [, group, partial] = requestGroup;
    const fields: RuleSuggestion[] =
      group === "params"
        ? [
            {
              label: "@request.params.collection",
              text: "collection",
              detail: "Collection name",
            },
            ...(hasId
              ? [
                  {
                    label: "@request.params.id",
                    text: "id",
                    detail: "Record ID",
                  },
                ]
              : []),
          ]
        : write
          ? writableRecordFields(target, operation === "create")
              .filter((field) => !isCredential(target, field))
              .flatMap(({ name, type }) => [
                {
                  label: `@request.body.${name}`,
                  text: name,
                  detail: `Submitted ${type} value`,
                },
                {
                  label: `@request.body.${name}:isset`,
                  text: `${name}:isset`,
                  detail: "Whether the field was submitted",
                },
              ])
          : [];
    return finish(
      cursor - partial.length,
      fields.filter(({ text }) => text.startsWith(partial)),
    );
  }

  const allowedScopes = [
    { label: "@auth", detail: "The caller" },
    { label: "@request", detail: "The HTTP request" },
    ...(operation !== "create"
      ? [{ label: "@record", detail: "The stored row" }]
      : []),
    ...(operation === "create" || operation === "update"
      ? [{ label: "@new", detail: "The proposed row" }]
      : []),
  ];
  const frames = openCalls(code);
  const call = frames.at(-1);
  const lookupName = frames.find(({ lookup }) => lookup !== undefined)?.lookup;
  const lookup = catalog.find(
    ({ name, isSystem }) => name === lookupName && !isSystem,
  );
  if (lookupName === undefined && call?.name && call.lookup === undefined) {
    const partial = before.slice(call.from).match(/^\s*([a-z0-9_]*)$/)?.[1];
    if (partial !== undefined)
      return finish(
        cursor - partial.length,
        catalog
          .filter(
            ({ name, isSystem }) =>
              (call.name === "empty" || !isSystem) && name.startsWith(partial),
          )
          .map(({ name, kind }) => ({
            label: name,
            text: name,
            detail: `${kind === "auth" ? "Auth" : "Base"} collection`,
          })),
      );
  }

  const reference = code.match(
    /(?<![a-z0-9_@.])(@?[a-z_][a-z0-9_]*)\s*\.\s*([a-z0-9_]*)$/,
  );
  if (reference) {
    const [, scope, partial] = reference;
    if (scope === "@request") {
      return finish(
        cursor - partial.length,
        [
          { text: "method", detail: "HTTP method" },
          { text: "params.", detail: "Route parameters" },
          { text: "query[", detail: "Read a query parameter by name" },
          ...(write
            ? [{ text: "body.", detail: "Submitted writable fields" }]
            : []),
        ]
          .filter(({ text }) => text.startsWith(partial))
          .map(({ text, detail }) => ({
            text,
            detail,
            label: `@request.${text}`,
          })),
      );
    }
    if (scope === "@auth")
      return finish(
        cursor - partial.length,
        authFields
          .filter(([name]) => name.startsWith(partial))
          .map(([name, detail]) => ({
            label: `${scope}.${name}`,
            text: name,
            detail,
          })),
      );
    const lookupField = scope === lookup?.name;
    const selected = allowedScopes.some(({ label }) => label === scope)
      ? target
      : lookupField
        ? lookup
        : undefined;
    return (
      selected &&
      finish(
        cursor - partial.length,
        collectionFields(selected, lookupField)
          .filter(({ name }) => name.startsWith(partial))
          .map(({ name, type }) => ({
            label: `${scope}.${name}`,
            text: name,
            detail: type,
          })),
      )
    );
  }

  const scope = code.match(/(?<![a-z0-9_@.])(@[a-z0-9_]*)$/)?.[1];
  if (scope)
    return finish(
      cursor - scope.length,
      allowedScopes
        .filter(({ label }) => label.startsWith(scope))
        .map(({ label, detail }) => ({
          label: `${label}.`,
          text: `${label}.`,
          detail,
        })),
      wordEnd + Number(after[suffix] === "."),
    );

  const word = code.match(/(?:[,(=!]|\s)([a-z_][a-z0-9_]*)?$/);
  const bare = word?.[1] ?? "";
  if (word && lookup?.name.startsWith(bare))
    return finish(
      cursor - bare.length,
      collectionFields(lookup, true).map(({ name, type }) => ({
        label: `${lookup.name}.${name}`,
        text: `${lookup.name}.${name}`,
        detail: type,
      })),
    );
  return undefined;
}
