import type { Collection, CollectionField, RuleOperation } from "./api";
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
      /^[a-z][a-z0-9_]*$/.test(name) &&
      (!visibleOnly || !hidden) &&
      !(
        collection.kind === "auth" &&
        ["email", "password", "password_verifier"].includes(name)
      ),
  );
}

function fieldSuggestion(
  scope: string,
  name: string,
  detail: string,
): RuleSuggestion {
  return { label: `${scope}.${name}`, text: name, detail };
}

function callerSuggestions(
  partial: string,
  collections: readonly RuleCollection[],
  followingDot: boolean,
): RuleSuggestion[] {
  const qualifiers =
    partial || followingDot
      ? collections
          .filter(({ name }) => name.startsWith(partial))
          .map(({ name }) =>
            fieldSuggestion(
              "@auth",
              `${name}.`,
              "Fields from this auth collection",
            ),
          )
      : [];
  if (followingDot) return qualifiers;

  const builtIn = authFields
    .filter(([name]) => name.startsWith(partial))
    .map(([name, detail]) => fieldSuggestion("@auth", name, detail));
  const byName = new Map<
    string,
    { collection: string; type: CollectionField["type"] }[]
  >();
  for (const collection of collections) {
    for (const { name, type } of collectionFields(collection, true)) {
      if (
        !name.startsWith(partial) ||
        authFields.some(([builtIn]) => builtIn === name)
      )
        continue;
      const definitions = byName.get(name) ?? [];
      definitions.push({ collection: collection.name, type });
      byName.set(name, definitions);
    }
  }
  const custom = [...byName].flatMap(([name, definitions]) => {
    const type = definitions[0].type;
    return definitions.every((definition) => definition.type === type)
      ? [fieldSuggestion("@auth", name, `Caller field · ${type}`)]
      : definitions.map(({ collection, type }) =>
          fieldSuggestion(
            "@auth",
            `${collection}.${name}`,
            `Caller field in ${collection} · ${type}`,
          ),
        );
  });
  return [...builtIn, ...custom, ...qualifiers];
}

const changedDetail = "Whether the stored and proposed values differ";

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
  const followingDot = after.slice(suffix).match(/^\s*\./)?.[0];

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

  // Literal lists cannot contain references or function calls. Query-key
  // completion above handles its own brackets and quoted keys.
  if (code.lastIndexOf("[") > code.lastIndexOf("]")) return undefined;

  const authCollections = catalog.filter(
    ({ kind, isSystem }) => kind === "auth" && !isSystem,
  );
  const rowScopeAvailable = (scope: string) =>
    (scope === "@record" && operation !== "create") ||
    (scope === "@new" && write);
  function relatedCollection(field: CollectionField) {
    if (field.type !== "relation") return;
    const related =
      field.target === target.name
        ? target
        : catalog.find(({ name }) => name === field.target);
    if (related && !related.isSystem) return related;
  }

  const changed = code.match(
    /(?<![a-z0-9_@.])@new\s*\.\s*([a-z0-9_]+)\s*:\s*([a-z0-9_]*)$/,
  );
  if (changed) {
    const [, name, partial] = changed;
    if (
      operation !== "update" ||
      !collectionFields(target, false).some((field) => field.name === name) ||
      !"changed".startsWith(partial)
    )
      return undefined;
    return finish(cursor - partial.length, [
      {
        label: `@new.${name}:changed`,
        text: "changed",
        detail: changedDetail,
      },
    ]);
  }

  const qualified = code.match(
    /(?<![a-z0-9_@.])(@[a-z_][a-z0-9_]*)\s*\.\s*([a-z0-9_]+)\s*\.\s*([a-z0-9_]*)$/,
  );
  if (qualified) {
    const [, scope, qualifier, partial] = qualified;
    if (followingDot) return undefined;
    const relation = rowScopeAvailable(scope)
      ? collectionFields(target, false).find(({ name }) => name === qualifier)
      : undefined;
    const collection =
      scope === "@auth"
        ? authCollections.find(({ name }) => name === qualifier)
        : relation && relatedCollection(relation);
    if (!collection) return undefined;
    return finish(
      cursor - partial.length,
      collectionFields(collection, true)
        .filter(({ name }) => name.startsWith(partial))
        .map(({ name, type }) =>
          fieldSuggestion(
            `${scope}.${qualifier}`,
            name,
            `${collection.name} field · ${type}`,
          ),
        ),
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
        callerSuggestions(partial, authCollections, followingDot !== undefined),
        wordEnd + (followingDot?.length ?? 0),
      );
    const lookupField = scope === lookup?.name;
    const rowScope = rowScopeAvailable(scope);
    const selected = rowScope ? target : lookupField ? lookup : undefined;
    if (!selected) return undefined;
    return finish(
      cursor - partial.length,
      collectionFields(selected, lookupField)
        .filter(({ name }) => name.startsWith(partial))
        .flatMap((field) => {
          const { name, type } = field;
          const related = rowScope && relatedCollection(field);
          const items = followingDot
            ? []
            : [fieldSuggestion(scope, name, type)];
          if (related)
            items.push(
              fieldSuggestion(
                scope,
                `${name}.`,
                `Fields from linked ${related.name}`,
              ),
            );
          if (
            scope === "@new" &&
            operation === "update" &&
            partial === name &&
            suffix === 0 &&
            !followingDot &&
            !after.trimStart().startsWith(":")
          )
            items.push(
              fieldSuggestion(scope, `${name}:changed`, changedDetail),
            );
          return items;
        }),
      wordEnd + (followingDot?.length ?? 0),
    );
  }

  const scope = code.match(/(?<![a-z0-9_@.])(@[a-z0-9_]*)$/)?.[1];
  if (scope) {
    const scopes = allowedScopes
      .filter(({ label }) => label.startsWith(scope))
      .map(({ label, detail }) => ({
        label: `${label}.`,
        text: `${label}.`,
        detail,
      }));
    if (!followingDot && "@now".startsWith(scope))
      scopes.push({
        label: "@now",
        text: "@now",
        detail: "Current server timestamp",
      });
    return finish(
      cursor - scope.length,
      scopes,
      wordEnd + (followingDot?.length ?? 0),
    );
  }

  const membership = code.match(/\s+(in?)?$/);
  if (membership?.index !== undefined) {
    const operand = before.slice(0, membership.index).trimEnd();
    const partial = membership[1] ?? "";
    const word = partial + after.slice(0, suffix);
    if (
      "in".startsWith(word) &&
      /(?:["\])]|(?:@[a-z_]\w*\s*\.\s*[\w.]+|@now|[a-z_]\w*\s*\.\s*\w+|\b(?:true|false)|\d))$/.test(
        operand,
      )
    ) {
      const bracket = after.slice(suffix).match(/^\s*\[/)?.[0];
      return finish(
        cursor - partial.length,
        [
          {
            label: "in",
            text: "in [",
            detail: "Match a value against a list of literals",
          },
        ],
        wordEnd + (bracket?.length ?? 0),
      );
    }
  }

  const functionPrefix = code.match(
    /(?:^|[(!,=<>]|&&|\|\|)\s*([a-z_][a-z0-9_]*)$/,
  )?.[1];
  if (functionPrefix) {
    const paren = after.slice(suffix).match(/^\s*\(/)?.[0];
    const functions = [
      {
        label: "starts_with(",
        text: "starts_with(",
        detail: "Check a case-sensitive text prefix",
      },
      {
        label: "length(",
        text: "length(",
        detail: "Count Unicode code points in text",
      },
    ];
    const matches = functions.filter(({ text }) =>
      text.startsWith(functionPrefix),
    );
    if (matches.length)
      return finish(
        cursor - functionPrefix.length,
        matches,
        wordEnd + (paren?.length ?? 0),
      );
  }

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
