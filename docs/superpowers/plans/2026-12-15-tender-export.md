# Hayloft: Expenses, Receipts & Tender Export — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Hayloft capture everything Tender needs from Harvest — expenses, expense categories, receipt files, retainer traces — and write it all out as one versioned export bundle that Tender can import.

**Architecture:** Expenses and expense categories are new fetcher resources following the existing `resources.ts` + `schema.sql` pattern. Receipt files are downloaded by a new fetcher step into a Postgres `expense_receipts` table (bytea), so they survive on Railway's ephemeral disk. A new `export` CLI streams every exported table as JSON Lines plus receipt files into one zip with a manifest.

**Tech Stack:** Node ≥20, TypeScript (ESM, `.js` import suffixes), Postgres via `pg` and `src/lib/db.ts` helpers, commander, vitest (new), yazl/yauzl (new).

**Spec:** `desrosj/tender` → `docs/superpowers/specs/2026-12-15-tender-design.md`, sections 3.11 (Import from Hayloft) and 3.12 (Required Hayloft changes). This plan covers 3.12 only; Tender's importer is a later plan.

## Global Constraints

- `npm run typecheck` must pass before every commit (CLAUDE.md).
- Reuse `q`, `qOne`, `qScalar`, `exec`, `withTx`, `named` from `src/lib/db.ts`; no new DB layer.
- New Harvest resources: entry in `src/fetcher/resources.ts` + table in `src/db/schema.sql` with parsed columns plus `raw_json JSONB`.
- `schema.sql` is re-applied on every migrate: new tables use `CREATE TABLE IF NOT EXISTS`; any column added to an existing table uses `ALTER TABLE … ADD COLUMN IF NOT EXISTS`.
- Receipts are stored in Postgres (`BYTEA`), never on local disk (Railway disk is ephemeral). *(plan call)*
- Export format id `"hayloft-export"`, `format_version: 1`. Any later breaking change bumps the version.
- No Harvest credentials or tokens ever written into the export.

## Review Focus

1. **Receipt URL expired or needs auth** — a stored receipt URL that returns 401/403/404 must lead to a re-fetch of that expense and one retry, not a silent skip. (Task 3)
2. **Export run before all receipts are downloaded** — the owner may cancel Harvest right after exporting; the CLI must refuse (exit 1) and list the missing receipts unless `--allow-missing-receipts` is passed. (Task 5)
3. **Large tables** — years of time entries must stream in batches, not load into memory; a table larger than one batch must export every row exactly once. (Task 5)
4. **Re-running the fetch** — receipts already stored are not downloaded again, but a receipt whose Harvest file changed (different `file_name` or `file_size`) is. (Task 3)
5. **Awkward receipt file names** — names with slashes, `..`, or duplicate names must produce safe, unique paths inside the zip. (Task 5)

---

### Task 1: Test scaffold (vitest + test database)

Folds in backlog task `^bl-tests` (db helpers + upsert part).

**Files:**
- Modify: `package.json` (devDeps `vitest`; script `"test": "vitest run"`)
- Create: `vitest.config.ts`
- Create: `tests/helpers/db.ts`
- Create: `tests/fetcher/upsert.test.ts`
- Modify: `.github/workflows/ci.yml` (add `test` job with a `postgres:17` service, `DATABASE_URL=postgresql://hayloft:dev@localhost:5432/hayloft_test`)
- Modify: `CONTRIBUTING.md` (how to run tests: `docker compose up -d`, create `hayloft_test` db, `npm test`)

**Interfaces:**
- Produces: `resetDb(): Promise<void>` in `tests/helpers/db.ts` — drops and recreates schema `public`, then runs `migrate()`. Tests require `DATABASE_URL` to point at a database whose name ends in `_test`; `resetDb` throws otherwise (guards the owner's real archive).
- Produces: `vitest.config.ts` with `fileParallelism: false` (one shared DB) and `test.env` = `{ HARVEST_ACCOUNT_ID: "1", HARVEST_ACCESS_TOKEN: "tok_test_secret" }` so `loadEnv({ requireHarvest: true })` works under stubbed `fetch`.
- `resetDb` reads `process.env.DATABASE_URL` directly for its `_test` guard (not `loadEnv()`, which caches).

- [ ] **Step 1: Write the failing test** `tests/fetcher/upsert.test.ts`

```ts
it("flattens nested objects to _id columns and keeps raw_json", async () => {
  await resetDb();
  const def = RESOURCES_BY_NAME.get("projects")!;
  await upsertBatch(def, [{ id: 7, name: "Site", client: { id: 3, name: "Acme" } }]);
  const row = await qOne<{ client_id: number; raw_json: { client: { name: string } } }>(
    "SELECT client_id, raw_json FROM projects WHERE id = 7");
  expect(row!.client_id).toBe(3);
  expect(row!.raw_json.client.name).toBe("Acme");
});
it("upserts by id (second write updates, not duplicates)", /* write id 7 twice with different names; count = 1, name = second */);
it("resetDb refuses a database not ending in _test", /* temporarily set DATABASE_URL to …/hayloft; expect rejects */);
```

- [ ] **Step 2: Run** `npm test` — Expected: FAIL (vitest/helpers missing).
- [ ] **Step 3: Add vitest, config, `resetDb`, CI job, CONTRIBUTING notes.**
- [ ] **Step 4: Run** `npm test` and `npm run typecheck` — Expected: 3 passing, typecheck clean.
- [ ] **Step 5: Commit** — `git commit -m "Add vitest scaffold with test database helper"`

---

### Task 2: Expenses and expense categories resources

**Files:**
- Modify: `src/db/schema.sql` (new tables)
- Modify: `src/fetcher/resources.ts` (two entries)
- Create: `tests/fetcher/expenses.test.ts`
- Create: `tests/fixtures/harvest-expense.json` (one Harvest expense object with receipt, one without)

**Interfaces:**
- Produces table `expense_categories`: `id BIGINT PK, name TEXT, unit_name TEXT, unit_price NUMERIC, is_active BOOLEAN, created_at, updated_at TIMESTAMPTZ, raw_json JSONB`.
- Produces table `expenses`: `id BIGINT PK, spent_date DATE, user_id, client_id, project_id, expense_category_id, user_assignment_id, invoice_id BIGINT, notes TEXT, units NUMERIC, total_cost NUMERIC, billable, is_billed, is_closed, is_locked BOOLEAN, locked_reason TEXT, receipt JSONB, created_at, updated_at TIMESTAMPTZ, raw_json JSONB`; indexes on `spent_date`, `project_id`, `client_id`, `invoice_id`.
- Produces resources `expense_categories` (path `/expense_categories`, envelope `expense_categories`, `supportsUpdatedSince`) and `expenses` (path `/expenses`, envelope `expenses`, `dependsOn: ["projects", "users", "expense_categories"]`, `supportsUpdatedSince`, `jsonFields: ["receipt"]`).

`receipt` is `{ url, file_name, file_size, content_type }` or `null` in Harvest's API; it has no `id`, so it must be in `jsonFields` to land in the JSONB column instead of being mangled.

- [ ] **Step 1: Write failing tests**

```ts
it("stores an expense with its foreign keys and receipt metadata", async () => {
  await resetDb();
  await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [fixture.withReceipt]);
  const row = await qOne("SELECT * FROM expenses WHERE id = @id", { id: fixture.withReceipt.id });
  expect(row).toMatchObject({ client_id: 3, project_id: 7, expense_category_id: 11, invoice_id: 42, total_cost: 49 });
  expect(row!.receipt).toEqual({ url: expect.any(String), file_name: "stock.pdf", file_size: 1234, content_type: "application/pdf" });
});
it("stores an expense without a receipt (receipt IS NULL)", /* fixture.withoutReceipt */);
it("fetchOrder puts expense_categories and projects before expenses", /* index comparisons */);
it("runResource pages through /expenses", /* vi.stubGlobal fetch returning 2 pages; expect 3 rows */);
```

- [ ] **Step 2: Run** `npx vitest run tests/fetcher/expenses.test.ts` — Expected: FAIL (no table / unknown resource).
- [ ] **Step 3: Add tables and resource entries.**
- [ ] **Step 4: Run** the tests, `npm test`, `npm run typecheck` — Expected: all pass.
- [ ] **Step 5: Commit** — `git commit -m "Fetch Harvest expenses and expense categories"`

---

### Task 3: Receipt downloads

**Files:**
- Modify: `src/db/schema.sql` (table `expense_receipts`)
- Create: `src/fetcher/receipts.ts`
- Modify: `src/fetcher/resources.ts` (resource entry `expense_receipts`, `dependsOn: ["expenses"]`, `path: ""`, `envelopeKey: ""`, `table: "expense_receipts"`)
- Modify: `src/fetcher/runner.ts` (dispatch `expense_receipts` to `runReceipts`, like `company`)
- Modify: `src/fetcher/cli.ts` (after the run, print each failed receipt: expense id + error; exit code 1 if any failed)
- Create: `tests/fetcher/receipts.test.ts`

**Interfaces:**
- Produces table `expense_receipts`: `expense_id BIGINT PRIMARY KEY, file_name TEXT NOT NULL, content_type TEXT, file_size BIGINT, sha256 TEXT NOT NULL, content BYTEA NOT NULL, downloaded_at TIMESTAMPTZ NOT NULL`.
- Produces in `src/fetcher/receipts.ts`:
  - `type ReceiptResult = { downloaded: number; skipped: number; failed: { expenseId: number; error: string }[] }`
  - `downloadReceipts(opts?: { onProgress?: (done: number, total: number) => void }): Promise<ReceiptResult>`
  - `runReceipts(opts: RunResourceOpts)` in `runner.ts` returning `{ itemsSeen, itemsWritten }` and calling `setLastSync("expense_receipts", …)` with `last_error` = count of failures (or null).

Behaviour:
- Work list: expenses where `receipt IS NOT NULL` and either no `expense_receipts` row, or the row's `file_name`/`file_size` differ from `receipt->>'file_name'`/`receipt->>'file_size'`.
- Download order per receipt: GET `receipt.url` with no auth → if 401/403, retry with Harvest auth headers (`Authorization`, `Harvest-Account-Id`, `User-Agent`, as in `src/lib/harvest.ts`; export a small `harvestAuthHeaders()` from there rather than duplicating) → if still 401/403/404, `harvestFetch("/expenses/{id}")`, upsert the fresh expense, and retry once with its new URL → else record in `failed`. A failure never throws out of `downloadReceipts`.
- Store `sha256` (hex) of the bytes. Respect the existing general-API throttle only for `harvestFetch` calls (receipt file hosts are not the API).

- [ ] **Step 1: Write failing tests** (stub `fetch` with `vi.stubGlobal`)

```ts
it("downloads a receipt and stores bytes + sha256", /* expect row.content equals stub bytes; sha256 = createHash("sha256") hex */);
it("skips expenses without a receipt", /* receipt null → downloaded 0, skipped 0, no request made */);
it("does not re-download an unchanged receipt", /* run twice → second run downloaded 0, fetch called once */);
it("re-downloads when Harvest's file_name or file_size changed", /* update expenses.receipt.file_size → downloaded 1 */);
it("retries with Harvest auth headers after a 403", /* first call 403, second (with Authorization header) 200 → downloaded 1 */);
it("re-fetches the expense for a fresh URL after auth also fails", /* url A 404 twice; /v2/expenses/{id} returns url B; url B 200 → downloaded 1, expenses.receipt.url = B */);
it("reports a receipt that cannot be fetched without throwing", /* all calls 404 → failed = [{ expenseId, error }] */);
```

- [ ] **Step 2: Run** `npx vitest run tests/fetcher/receipts.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** table, `receipts.ts`, runner dispatch, resource entry, CLI failure report.
- [ ] **Step 4: Run** tests, `npm test`, `npm run typecheck` — Expected: all pass. Also `npm run fetch -- --list` shows `expense_receipts` after `expenses`.
- [ ] **Step 5: Commit** — `git commit -m "Download expense receipts into Postgres"`

---

### Task 4: Retainer investigation

Retainers are not fetched today and Harvest's API may not expose them. This task produces the evidence Tender's importer needs, either way.

**Files:**
- Create: `src/scripts/retainer-report.ts` (+ script `"retainer-report": "tsx src/scripts/retainer-report.ts"`)
- Create: `tests/scripts/retainer-report.test.ts`
- Create: `docs/retainers.md`

**Interfaces:**
- Produces `summarizeRetainers(rows: { id: number; number: string; retainer_id: number; client_id: number; amount: number; issue_date: string; state: string; raw_json: Record<string, unknown> }[]): RetainerSummary[]`
- `type RetainerSummary = { retainerId: number; clientId: number; invoices: { id: number; number: string; amount: number; issueDate: string; state: string }[]; total: number; retainerKeys: string[] }` — `retainerKeys` = every key path in the invoices' `raw_json` whose name contains `retainer`, so we can see what Harvest actually sends. Sorted by `retainerId`, invoices by `issueDate`.

- [ ] **Step 1: Write failing test** — two invoices on retainer 5, one on retainer 9, one with `retainer_id` null → two summaries; retainer 5 has 2 invoices in date order, `total` = sum; `retainerKeys` includes `"retainer_id"`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** `summarizeRetainers` and the script (prints a table per retainer plus the distinct `retainerKeys`).
- [ ] **Step 4: Run** tests + typecheck — Expected: pass.
- [ ] **Step 5: Write `docs/retainers.md`**: what Hayloft has (`invoices.retainer_id`, raw JSON), how to run the report, and an **owner checklist**: (a) check Harvest's API docs for a retainers endpoint (help.getharvest.com/api-v2), (b) if one exists, add `^tn-retainers-fetch` to `TASKS.md` to fetch it as a resource, (c) otherwise note each retainer's deposits from the Harvest UI for Tender's manual import step.
- [ ] **Step 6: Commit** — `git commit -m "Add retainer report and investigation notes"`

---

### Task 5: Export bundle

**Files:**
- Modify: `package.json` (deps `yazl`; devDeps `yauzl`, `@types/yazl`, `@types/yauzl`; script `"export": "tsx src/export/cli.ts"`)
- Create: `src/export/tables.ts`
- Create: `src/export/bundle.ts`
- Create: `src/export/cli.ts`
- Create: `tests/export/bundle.test.ts`
- Create: `docs/export-format.md`

**Interfaces:**
- `src/export/tables.ts`: `EXPORT_TABLES: { table: string; parentKey?: "invoice_id" | "estimate_id" }[]`, in this order: `company, users, roles, clients, client_contacts, projects, tasks, task_assignments, user_assignments, expense_categories, expenses, invoice_item_categories, invoices, invoice_line_items (invoice_id), invoice_payments (invoice_id), invoice_messages (invoice_id), estimate_item_categories, estimates, estimate_line_items (estimate_id), estimate_messages (estimate_id), time_entries`. Not exported: `sync_state, fetch_runs, search_index, user_teammates, expense_receipts` (receipts go in as files).
- `src/export/bundle.ts`:
  - `type Manifest = { format: "hayloft-export"; format_version: 1; exported_at: string; hayloft_version: string; tables: Record<string, number>; receipts: { expense_id: number; path: string; file_name: string; content_type: string | null; sha256: string; size: number }[]; missing_receipts: number[] }`
  - `exportRows(table: string, parentKey?: string): AsyncGenerator<Record<string, unknown>>` — yields each row's `raw_json`, with `parentKey` set from the column when the raw object lacks it. Keyset pagination `WHERE id > @after ORDER BY id LIMIT 1000` (`company` and the child tables also have `id`).
  - `receiptPath(expenseId: number, fileName: string): string` → `receipts/<expenseId>/<safe name>`; safe name = basename with `/`, `\`, control chars replaced by `_`, leading dots stripped, empty → `receipt`.
  - `writeBundle(outPath: string): Promise<Manifest>` — zip layout: `manifest.json`, `data/<table>.jsonl` (one JSON object per line, every table present even if empty), `receipts/...`. `missing_receipts` = ids of expenses with `receipt IS NOT NULL` and no `expense_receipts` row.
- `src/export/cli.ts`: `npm run export -- --out <file.zip> [--allow-missing-receipts]`. Prints table counts and receipt count. If `missing_receipts` is non-empty: print the ids and the hint `run: npm run fetch -- --resource expense_receipts`, delete the zip and exit 1 — unless `--allow-missing-receipts`, then warn and exit 0.

- [ ] **Step 1: Write failing tests** (seed with `upsertBatch`/`q`, write to `os.tmpdir()`, read back with yauzl)

```ts
it("writes a manifest with format, version and per-table counts", /* manifest.format === "hayloft-export", format_version === 1, tables.expenses === 2, tables.time_entries === 2500 */);
it("exports every row of a table larger than one batch exactly once", /* insert 2,500 time_entries with one INSERT … SELECT FROM generate_series(1, 2500) (raw_json = jsonb_build_object('id', g)) → 2,500 lines, 2,500 distinct ids */);
it("adds the parent id to child rows", /* every invoice_line_items line has invoice_id; every estimate_messages line has estimate_id */);
it("includes receipt files with matching sha256", /* receipts/<id>/stock.pdf bytes hash === manifest sha256 */);
it("lists expenses whose receipt was never downloaded", /* missing_receipts === [id] */);
it("makes safe, unique receipt paths", () => {
  expect(receiptPath(1, "../../etc/passwd")).toBe("receipts/1/passwd");
  expect(receiptPath(2, "a/b\\c.pdf")).toBe("receipts/2/c.pdf");
  expect(receiptPath(3, "")).toBe("receipts/3/receipt");
});
it("writes empty jsonl files for empty tables", /* data/estimates.jsonl exists, 0 lines */);
it("never includes Harvest credentials", /* zip bytes do not contain "tok_test_secret" (set in vitest env) */);
```

- [ ] **Step 2: Run** `npx vitest run tests/export` — Expected: FAIL.
- [ ] **Step 3: Implement** `tables.ts`, `bundle.ts`, `cli.ts`.
- [ ] **Step 4: Run** tests, `npm test`, `npm run typecheck` — Expected: all pass.
- [ ] **Step 5: Write `docs/export-format.md`** — the contract Tender's importer reads: zip layout, manifest fields, that each JSONL object is Harvest's own API object (as returned by API v2) plus the injected parent key, the table list, and the versioning rule.
- [ ] **Step 6: Commit** — `git commit -m "Add export bundle for Tender import"`

---

### Task 6: Demo data, docs, task list

**Files:**
- Modify: `src/scripts/seed-demo.ts` (5 expense categories; ~20 expenses across existing demo projects, some invoiced on demo invoices, some with `receipt` metadata; 2 rows in `expense_receipts` with a tiny generated PDF so one expense is deliberately left missing for the export warning)
- Modify: `README.md` (expenses + receipts now archived; new "Export for Tender" section with `npm run fetch`, `npm run export`, the receipts warning, and "keep Harvest active until the export runs clean")
- Modify: `TASKS.md`

- [ ] **Step 1: Extend seed-demo.**
- [ ] **Step 2: Verify locally:** `docker compose up -d && npm run migrate && npm run seed-demo && npm run export -- --out /tmp/demo.zip` — Expected: exits 1 listing exactly one missing receipt; with `--allow-missing-receipts` exits 0 and the zip contains `manifest.json`, `data/expenses.jsonl` with ~20 lines, 2 receipt files.
- [ ] **Step 3: Update README.**
- [ ] **Step 4: Update `TASKS.md`:** check off `^tn-expenses`, `^tn-retainers`, `^tn-export` (move to Done); mark `^bl-tests` partially done by narrowing it to "Tests for auth and web routes"; add backlog `- [ ] Expenses list/detail pages in the web UI #feature ^bl-expenses-ui`.
- [ ] **Step 5: Run** `npm test && npm run typecheck` — Expected: pass.
- [ ] **Step 6: Commit** — `git commit -m "Seed demo expenses and document the Tender export"`

---

## After this plan (owner steps, not code)

1. Deploy, then `npm run fetch` against the real Harvest account (full mode) — includes expenses and receipts.
2. `npm run retainer-report`; follow `docs/retainers.md`.
3. `npm run export -- --out hayloft-export.zip` until it exits cleanly. Keep the zip; re-run the fetch + export right before cancelling Harvest.
