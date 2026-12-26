# Dashboard design direction

Stackwick is a developer console for inspecting and changing a running backend. Success means an operator can find a record, tell what state it is in, and make a deliberate change without hunting through the UI.

## Design principles

- **Put data first.** Use a compact collection sidebar and a wide table. Put contextual actions next to the data they affect. Open details beside the table on wide screens so operators keep their place.
- **Keep the visual language quiet.** Use neutral surfaces, thin borders, compact spacing, and one accent for primary actions and focus. Use system fonts for UI text and monospace for IDs, field keys, JSON, and rule expressions. Reserve status colors for things that need attention and pair them with text. Skip hero panels, gradients, decorative cards, and animation that slows down work.
- **Keep common work quick.** Rows and controls must work by keyboard with visible focus. Make IDs and raw values easy to copy. Preserve the selected collection, tab, and page while inspecting a record. Use straightforward labels: **New record**, **Save changes**, **Delete record**.
- **Show state and consequences.** Distinguish `null`, empty strings, absent fields, loading, and empty results. Keep drafts on save failure and show errors next to the relevant input, including rule compiler diagnostics. Make edits explicit; confirm destructive actions and identify the target in the confirmation.
- **Stay close to the API.** Use the same-origin HTTP API and its terminology. Show system collection definitions as read-only. The server owns permissions and validation. Expose only capabilities the API supports.

## Forms and drawers

Use one form pattern across first-admin setup, records, collection settings, and snapshot import:

- Right-side drawers keep the table in view, with a fixed header, optional tabs, a scrolling body, and footer actions aligned to the right. Delete confirmation and read-only system definitions use the same drawer frame.
- Labels sit above compact controls. Field keys and types use monospace, optional help text sits directly below the control, and required fields carry an asterisk. Validation messages stay beside the field they affect.
- Collection field and index rows are collapsible accordions. Their summaries show the name plus type, required, hidden, or unique badges so an operator can scan a schema without expanding every row. Validation checks stay grouped under each field.
- Rule cards pair one source editor with its explanation and rule status. Save and cancel stay in the drawer footer so drafts change the backend only when saved.

## Workspace

```text
 Stackwick     Collections                                         Sign out
 ──────────────────────────────────────────────────────────────────────────
 Search collections…  Collections / notes       Collection settings   + New record
 Collections          ────────────────────────────────────────────────────
   notes              id            title                 updated_at
   users              [Copy] 51af…  Release notes         2026-12-24 …   →
 ▸ System             [Copy] 3c29…  Build checklist       2026-12-23 …   →
                      ────────────────────────────────────────────────────
                      Total: 2                               ‹ 1 ›
```

- **Shell:** Use a slim header, a searchable collection sidebar, and a wide records workspace. On narrow screens, let the operator show or hide the collection picker. Group system collections separately, and guide operators without an application collection toward creating one or importing a snapshot. Put collection actions above the table and the result count and pagination below it.
- **Records:** Show a paginated table with copyable IDs and typed values. Offer an exact filter and sort over visible fields, clear the active filter in one click, and go to page one when the operator applies new options. Keep the Open action visible when scrolling across wide tables, and put application values before generated timestamps. Opening a row reveals the full record in a read-only right-side drawer. Give editing its own explicit action. Keep the selected collection and page when the drawer closes. Use a full-width drawer on narrow screens.
- **CSV export:** Download all pages matching the applied filter in the current sort order. Use the same record List requests and visible table columns. Preserve text with CSV quoting and write spreadsheet formulas as text. The export reads multiple pages and stops if it detects a change in the schema or matching set.
- **API requests:** Open a drawer from the collection toolbar with copyable cURL examples for list, view, create, update, and delete. Use the current collection's endpoint and writable fields with example values, record ID placeholders, and a bearer token placeholder.
- **Sessions:** Show `__sessions` with the other system collections. Use the same records workspace to inspect, revoke, or delete a session. Do not show the verifier or a separate session endpoint.
- **Collection settings:** Open a separate right-side drawer. Its **Fields** tab shows fields and indexes, with required, nullable, and hidden states clearly labeled. System definitions remain inspectable and read-only.
- **API rules:** Use a tab in the collection settings drawer with one labeled source field per operation. Explain what each operation controls and distinguish unset, public, explicit denial, and conditional rules. **Admins only** clears the rule in the draft; saving remains explicit. Suggest caller fields after `@auth.`, qualifying fields whose types differ between auth collections. Suggest request context after `@request.`, operation-specific row fields and one-hop relation fields after `@record.` and `@new.`, and collection names and visible fields inside lookups. Suggest auth collections when comparing `@auth.collection`, and offer `@now`, `in`, `:changed`, `starts_with(`, and `length(` where applicable. Users can accept suggestions by keyboard or pointer. The Worker still compiles and validates the rule and reports errors beside it.
- **Relations:** Show the target and delete policy in field settings. Use plain labels for each outcome: block the deletion, clear the link, or delete referencing records. Only nullable relations offer the clear-link policy.
- **Field checks:** Show individually labeled controls for the selected type. Text fields offer length bounds, numeric fields offer value bounds, and supported types offer an allowed-value list. Timestamp defaults offer **On create** and **On create and update**; generated timestamps and relations do not offer check controls.
- **Schema snapshots:** Open a drawer from the collection sidebar. Export version 1 JSON, or choose a local file and preview the collection names before applying it. Display the destination revision and keep the selected file when an import conflicts so the operator can review it against the refreshed destination.

## Core workflow

After first-admin setup or sign-in, select a collection, navigate records with the keyboard, and inspect a record or copy its ID without losing your place. Create and edit records with typed forms, confirm deletions, and use the separate collection settings drawer for schema and rule changes.

Use React and Vite for the dashboard and TanStack Query to deduplicate and cache collection and record requests. Key record queries by collection and page, pass cancellation signals to fetch, and keep the cache scoped to the signed-in session. Keep the bearer token in memory.
