# API Rules v1: compiler specification

This specification covers the rules language for collection records. Each collection has one rule per operation: `list`, `view`, `create`, `update`, and `delete`.

## Syntax

| Form | Syntax |
| --- | --- |
| Literals | `true`, `false`, `null`, JSON strings, JSON numbers |
| Boolean operators | `!`, `&&`, `\|\|` |
| Comparisons | `=`, `!=`, `<`, `<=`, `>`, `>=` |
| List membership | `expression in [literal, ...]` |
| Null tests | `is null`, `is not null` |
| Grouping | `(expression)` |
| Text operations | `starts_with(text, prefix)`, `length(text)` |
| Collection lookup | `exists(collection, predicate)` |
| Collection emptiness | `empty(collection)` |

Keywords are lowercase. Collection and field names follow the catalog's identifier rules. From tightest to loosest, precedence is grouping and primary expressions, comparisons (including `in`) and null tests, `!`, `&&`, then `||`. Comparisons do not chain.

A rule must have boolean type. Boolean operators take boolean operands, with no truthiness. Equality compares matching scalar types; integers and reals can also be compared with each other. Text equality is case-sensitive. There are no implicit string-to-number conversions.

`in` accepts a nonempty list of non-null literals compatible with the operand's equality type. Each item uses one binding from the rule's existing limit. For example, `@new.status in ["draft", "review"]` tests the candidate status. Use `!(@new.status in ["draft", "review"])` to negate it. A null operand yields unknown in either form.

Ordering operators accept numbers, or timestamps compared with another timestamp or a canonical UTC timestamp string literal (with milliseconds). For example, `@record.published_at <= @now` grants access once a non-null publication time is reached. Timestamp equality still works with text operands, including existing rules; ordinary text fields and query values do not gain chronological ordering.

`starts_with(@new.slug, "docs-")` compares a literal prefix case-sensitively; `%` and `_` have no special meaning. The empty prefix matches every non-null text value. `length(@new.title) <= 120` counts Unicode code points, including separate combining marks. Both functions propagate null and require text operands. `length` returns null for text containing a NUL character rather than using SQLite's truncated length. Use collection field checks for limits that apply to every write.

Comparisons involving a null value produce unknown. Boolean operators use SQL's three-valued logic: `!unknown` is unknown, `false && unknown` is false, and `true || unknown` is true. Only a final true grants access. Use `is null` or `is not null` to test for null; reject a literal `null` in an ordinary comparison.

## Scopes

| Reference | Meaning | Operations |
| --- | --- | --- |
| `@auth.id`, `@auth.collection` | Live caller's account ID and collection; null for anonymous callers | All |
| `@auth.is_admin` | Whether the caller has a live system admin session; false for anonymous callers | All |
| `@auth.field` | Visible field from the live caller's record in their own auth collection | All |
| `@auth.collection_name.field` | Visible field from the live caller's record in the named application auth collection | All |
| `@record.field` | Stored row before any mutation | List, view, update, delete |
| `@new.field` | Validated candidate row, including retained values on a partial update | Create, update |
| `@new.field:changed` | Whether the candidate field differs from the stored value | Update |
| `@now` | Server UTC timestamp, captured once during rule evaluation and reused throughout the request | All |

Use `!@new.content:changed` to allow a PATCH that leaves `content` unchanged, including resubmitting the same value. Omission leaves a writable field unchanged; clearing a non-null value or assigning a value to a null field counts as a change. Two null values count as unchanged. A generated field can change even when omitted. To reject any submission of a writable field, including the same value, use `!@request.body.content:isset`.

### Live caller fields

`@auth.role in ["editor", "owner"]` reads `role` from the live caller's own application auth collection in the same D1 statement as the rule. When saving the rule, at least one application auth collection must expose the field and all visible declarations must agree on its type. For callers without a visible field of that type, including anonymous callers, it reads as null. Hidden fields and credentials are unavailable. Changes to the account take effect on the next request without signing in again.

Use `@auth.users.role` or add `@auth.collection = "users"` when only roles from `users` should grant access. Qualifying the reference also lets you use a field name shared by collections that declare different types. The built-in `@auth.id`, `@auth.collection`, and `@auth.is_admin` keep their original meanings.

For a role used in authorization, leave the account Create rule admin-only or require a safe signup role in `@new.role`. If users can edit their own profiles, include `!@new.role:changed` in the account Update rule so they cannot grant themselves privileges. These references do not change who can write the field.

### Request context

| Reference | Value | Operations |
| --- | --- | --- |
| `@request.method` | HTTP method, such as `"GET"` or `"PATCH"` | All |
| `@request.params.collection` | Collection name from the route | All |
| `@request.params.id` | Record ID from the route | View, update, delete |
| `@request.body.field` | Submitted value of a writable field, typed from the schema. Omitted fields and explicit `null` both read as `null`. | Create, update |
| `@request.body.field:isset` | `true` if the field was submitted, including as `null` | Create, update |
| `@request.query["key"]` | Decoded text value, or `null` if absent. No conversion or defaults. | All |

`@request.body` represents the submitted fields, while `@new` includes defaults and retained values. For example, `!@request.body.author:isset` rejects requests that submit `author`, even if the value is unchanged. Read-only and generated fields, credentials, headers, cookies, and IP addresses are outside the request scope. When an evaluated rule references a query key with multiple values, the request returns `400` (`invalid_rule_query`). Request values are caller-controlled; use `@auth` for identity and authorization.

Private credentials and session storage are never available as rule fields. The compiler rejects unknown names and scopes unavailable for the operation. For example, an update rule can check both the current owner and whether the update would change ownership:

```text
@auth.collection = "users" &&
@record.owner_id = @auth.id &&
@new.owner_id = @record.owner_id
```

An unset rule is admin-only. `true` grants public access for the operation; `false` grants no access beyond the live superuser bypass. System invariants apply even when a rule grants access or a superuser bypasses it.

## Collection lookups

### Single-hop relation traversal

`@record.project.owner = @auth.id` reads the visible `owner` field on the project linked by `project`. Use `@new.project.owner` to read through the proposed link on Create or Update. A null link or missing target returns null. A terminal relation field yields its stored ID; following a second link is unsupported.

Like `exists`, traversal reads application data directly for authorization. The target's View/List rules still govern record API reads, and hidden fields and credentials cannot be read through a link. A grant or denial may reveal facts about a related row, so use only fields suitable for that policy.

### Existence and emptiness

```text
@auth.collection = "users" &&
exists(project_members,
  project_members.project_id = @record.project_id &&
  project_members.user_id = @auth.id
)
```

Inside `exists`, qualify lookup fields with the collection name. That name is in scope only inside the lookup predicate; `@record` and `@new` still refer to the operation's target row. There is no `as` syntax. The compiler may use internal SQL aliases to distinguish outer and inner rows.

`exists` emits a correlated SQL `EXISTS` when the predicate references the outer row. It reads data directly without applying the looked-up collection's API rules. Since a grant can reveal that a matching row exists, `exists` permits only visible fields in application collections. Index fields used together in lookup predicates, such as `(project_id, user_id)` in this example.

`empty(collection)` compiles to `NOT EXISTS` and is true when the named collection has zero rows, regardless of its API rules. It works in any operation and can check the target collection or another registered collection, including `__admins` and `__sessions`. Internal tables such as `__collections` and `__migrations` are not collections. Neither `exists` nor `empty` can appear inside an `exists` predicate in v1.

## System admin policy

The `__admins.create` source installed by the initial bootstrap migration is `@auth.is_admin = true || empty(__admins)`, and the compiler lowers `empty(__admins)` to `NOT EXISTS` on the system admin table. For `__admins.create` only, the Worker evaluates that stored rule for callers without a live admin session, so the empty guard permits creating the first admin while `__admins` is empty. The check runs in the insert statement itself, keeping setup atomic when requests race. Once an admin exists, the rule denies anonymous creation. Other system collection operations still require a live superuser session, and the Worker rejects deleting the last admin so normal operations cannot reopen setup. Migrations never create an admin account.

## Compilation and execution

The standalone compiler is `compileApiRule(source, context)` in `src/authorization/api-rule-compiler.ts`. It takes no database or session input. Diagnostics identify the lex, parse, or compile phase and give a zero-based UTF-16 source offset. V1 limits source to 4,096 UTF-16 code units, 256 tokens, 24 levels of nesting, and 32 SQL bindings. Numeric literals must be finite, with integer values in the JavaScript safe-integer range. String literals reject unpaired surrogates.

1. Parse source into an AST with source locations. Bound source size, nesting, and expression complexity before emitting SQL.
2. Resolve identifiers and type-check against the target operation and the proposed catalog, including changes from the same schema save. Report invalid references or types with source locations.
3. Emit a parameterized SQL predicate, an ordered binding plan for literals and runtime values, and collection and field dependencies. SQL identifiers come from validated catalog metadata. The compiler controls the SQL structure.
4. Store source, compiler version, and the generated predicate and binding plan per operation in the collection catalog. Commit rules and schema changes under the same revision. A save that invalidates a rule dependency must update the affected rule in the same save or fail.

The generated predicate uses the query aliases `rule_record` and `rule_new` for stored and candidate rows when referenced. Auth and request values are separate SQL bindings. Auth bindings use the live caller; request body bindings use submitted fields on a validated write. Bindings and dependencies are emitted in traversal order; repeated dependencies are recorded once.

### D1 storage

The `__collections` catalog has five nullable `TEXT` rule columns: `list_rule`, `view_rule`, `create_rule`, `update_rule`, and `delete_rule`. Each holds one JSON object with `source` and `compiled` together. SQL `NULL` means unset; it is distinct from storing an explicit `false` rule. A record operation can select just its rule column.

The initial bootstrap migration leaves application collection rules unset and initializes all five `__admins` rules from the fixed compiler output, plus the admin-only `__sessions` rules. It doesn't create an admin account. Later system policy changes require a versioned migration. The Worker enforces all five stored rules for application collections. System collection operations and updates to an auth record's email or password require a live superuser session, except for first-admin creation through the stored `__admins.create` rule while `__admins` is empty.

To edit rules, include a `rules` object in an admin `PATCH /api/collections/:collection` alongside the usual schema revision, fields, and indexes. For each operation, omit its key to preserve the rule, send `null` to clear it, or send a source string to replace it. The Worker compiles the rule against the proposed catalog and commits it with the schema revision. Catalog responses expose rule source only.

Version 1 schema snapshots carry application collection definitions only; they do not include API rules. Imports preserve existing destination policies and leave new collections with unset rules, which require a live superuser. Clients edit rule source only through `PATCH /api/collections/:collection`; compiled SQL and bindings never appear in catalog responses. Unsupported stored compiler versions fail closed and can be regenerated from source by an explicit migration.

D1 evaluates the rule alongside live-session and schema-revision checks in the record query. Lists use the same predicate for items and totals, before pagination. Mutations apply the predicate in the statement that writes the row.
