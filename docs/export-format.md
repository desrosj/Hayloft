# Export bundle format

`npm run export` writes the whole archive as one zip: a migration export that
another tool can import, for example after you cancel Harvest. This document
is the contract between Hayloft and any importer.

```sh
npm run export -- --out hayloft-export.zip
```

The command first prints the fetch status of every exported resource, as
recorded by `npm run fetch` (`sync_state`), then the row count of every table
and the number of receipt files. It refuses to write the bundle (exit 1):

- while any exported resource has never completed a full fetch, or its last
  fetch failed or was skipped (for example Harvest answered 403, 404 or 422).
  Invoice payments, invoice messages and estimate messages are fetched once
  per invoice or estimate already in the archive, so they also count as
  incomplete while `invoices` or `estimates` is, or when that parent was
  fetched again after them (they may lack its newer rows). It lists those
  resources and the command to fetch them again, parents first
  (`npm run fetch -- --resource <names>`); a plain `npm run fetch` is the
  simplest fix. Line items count as part of `invoices` and `estimates`, which
  embed them; receipts are covered by the next check instead. Pass
  `--allow-incomplete-fetch` to write the bundle anyway, with a warning; the
  manifest does not record this.
- while any expense has a receipt in Harvest that was never downloaded, or
  that changed in Harvest (different file name or size) since it was
  downloaded: it lists those expense ids and the command to fetch them
  (`npm run fetch -- --resource expense_receipts`). Pass
  `--allow-missing-receipts` to write the bundle anyway; the ids are then
  listed in the manifest.

Both checks run before writing anything, and again against the exported
snapshot in case a fetch ran meanwhile. A failed or refused export never
leaves a partial zip at `--out`. Neither check can see records deleted in
Harvest after they were archived; see [Deleted records](#deleted-records).

The bundle contains no Harvest credentials.

## Zip layout

```
manifest.json
data/<table>.jsonl        one file per exported table, always present
receipts/<expense_id>/<file name>
```

Find entries by name; their order inside the zip is not significant
(`manifest.json` is currently written last).

All tables are read from one database snapshot, so the counts in the
manifest, the rows in `data/` and the files in `receipts/` agree with each
other even if a fetch runs at the same time.

## manifest.json

```json
{
  "format": "hayloft-export",
  "format_version": 1,
  "exported_at": "2026-12-15T18:04:11.532Z",
  "hayloft_version": "0.1.0",
  "tables": { "company": 1, "users": 12, "...": 0, "time_entries": 48210 },
  "receipts": [
    {
      "expense_id": 1001,
      "path": "receipts/1001/stock.pdf",
      "file_name": "stock.pdf",
      "content_type": "application/pdf",
      "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "size": 1234
    }
  ],
  "missing_receipts": []
}
```

| Field | Meaning |
|---|---|
| `format` | Always `"hayloft-export"`. |
| `format_version` | `1` for the format described here. See [Versioning](#versioning). |
| `exported_at` | When the export started, ISO 8601 UTC. |
| `hayloft_version` | The Hayloft version (`package.json`) that wrote the bundle. |
| `tables` | Number of lines in each `data/<table>.jsonl`, in the order of the table list below. Every exported table is present, `0` if empty. |
| `receipts` | One entry per receipt file in the zip, ordered by `expense_id`. |
| `receipts[].expense_id` | The expense the receipt belongs to (`id` in `data/expenses.jsonl`). |
| `receipts[].path` | Path of the file inside the zip. |
| `receipts[].file_name` | The original file name, as Harvest reported it, or `receipt-<expense_id>` when Harvest gave no name. Use this, not `path`, as the file's name. |
| `receipts[].content_type` | MIME type, or `null` if unknown. |
| `receipts[].sha256` | Lower-case hex SHA-256 of the file's bytes. |
| `receipts[].size` | File size in bytes. |
| `missing_receipts` | Ids of expenses that have a receipt in Harvest but whose file is not in the bundle: never downloaded, or changed in Harvest (file name or size) since the download, in which case the outdated file is left out. Empty unless the export was run with `--allow-missing-receipts`. |

## data/&lt;table&gt;.jsonl

UTF-8 JSON Lines: one JSON object per line, each line ending in `\n`, rows in
ascending `id` order. An empty table is an empty file.

Each object is Harvest's own API object as Harvest API v2 returned it (for
example one element of `time_entries` from `GET /v2/time_entries`), not
Hayloft's database columns: same keys and values, though key order may differ.
Nested objects such as `client`, `project` or `receipt` are kept as Harvest
sent them.

Two additions:

- Rows of child tables carry their parent's id, which Harvest's own child
  objects do not always include.
- The single `company` object has `"id": 1`. Harvest's `/company` returns no
  id; Hayloft adds this one so the row has a key.

| Table | Harvest resource | Added key |
|---|---|---|
| `company` | `GET /v2/company` | `id` (`1`) |
| `users` | `GET /v2/users` | |
| `roles` | `GET /v2/roles` | |
| `clients` | `GET /v2/clients` | |
| `client_contacts` | `GET /v2/contacts` | |
| `projects` | `GET /v2/projects` | |
| `tasks` | `GET /v2/tasks` | |
| `task_assignments` | `GET /v2/task_assignments` | |
| `user_assignments` | `GET /v2/user_assignments` | |
| `expense_categories` | `GET /v2/expense_categories` | |
| `expenses` | `GET /v2/expenses` | |
| `invoice_item_categories` | `GET /v2/invoice_item_categories` | |
| `invoices` | `GET /v2/invoices` (includes `line_items`) | |
| `invoice_line_items` | `line_items` of an invoice | `invoice_id` |
| `invoice_payments` | `GET /v2/invoices/{id}/payments` | `invoice_id` |
| `invoice_messages` | `GET /v2/invoices/{id}/messages` | `invoice_id` |
| `estimate_item_categories` | `GET /v2/estimate_item_categories` | |
| `estimates` | `GET /v2/estimates` (includes `line_items`) | |
| `estimate_line_items` | `line_items` of an estimate | `estimate_id` |
| `estimate_messages` | `GET /v2/estimates/{id}/messages` | `estimate_id` |
| `time_entries` | `GET /v2/time_entries` | |

Not exported: Hayloft's own bookkeeping (`sync_state`, `fetch_runs`,
`search_index`), `user_teammates`, and `expense_receipts`, whose files are in
`receipts/` instead.

### Deleted records

An invoice's or estimate's embedded `line_items` (in `data/invoices.jsonl` and
`data/estimates.jsonl`) are authoritative: they are Harvest's list as of that
parent's last fetch. The child tables follow Harvest too: each time a
parent's line items, payments or messages are fetched again, the ones Harvest
no longer lists are removed from `invoice_line_items`, `estimate_line_items`,
`invoice_payments`, `invoice_messages` and `estimate_messages`.

Hayloft never deletes top-level records (time entries, expenses, invoices,
clients and so on) that were deleted in Harvest. An archive that has been
fetched into over time can still hold them, with their child rows, and exports
them like any other row. An invoice or estimate deleted in Harvest answers 404
when its payments or messages are fetched: the fetch keeps what the archive
holds for it, goes on with the others, and lists its id in the fetch notes
(the `npm run fetch` summary and `sync_state.notes`). For a migration export that matches Harvest exactly,
run the final `npm run fetch` into a fresh, empty database while the Harvest
account is still active, and export from that database.

## receipts/

`receipts/<expense_id>/<safe name>` holds the receipt file of one expense,
byte for byte as downloaded from Harvest. The safe name is the last segment of
the original file name (split on `/` and `\`), with control characters
replaced by `_` and leading dots removed, or `receipt` if nothing is left. The
`expense_id` directory keeps paths unique even when names repeat. Each file's
SHA-256 is checked against the one recorded at download time before it is
written; a mismatch fails the export.

Only receipts of expenses that currently have a receipt in Harvest are
included. A stored file is left out when Harvest no longer shows a receipt on
the expense, when the expense is not in the archive, or when Harvest's file
name or size changed since the download (that expense is then listed in
`missing_receipts`).

An expense's `receipt` object in `data/expenses.jsonl` still holds Harvest's
`url` for the file. That URL stops working once the Harvest account is gone;
use the file in the bundle.

## Versioning

`format` and `format_version` identify the format. Any breaking change to
this document (a field removed, renamed or given a new meaning, a changed
layout) increases `format_version`. Additions that an importer can ignore,
such as a new table or a new manifest field, may happen within a version, so
importers should ignore what they do not know. An importer should refuse a
`format` it does not know or a `format_version` newer than it supports.
