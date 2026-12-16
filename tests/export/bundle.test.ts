import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yauzl from "yauzl";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePool, exec, q } from "../../src/lib/db.js";
import { RESOURCES, RESOURCES_BY_NAME } from "../../src/fetcher/resources.js";
import { upsertBatch } from "../../src/fetcher/upsert.js";
import { EXPORT_TABLES, exportResources } from "../../src/export/tables.js";
import {
  type Manifest,
  exportRows,
  fetchStatus,
  incompleteFetches,
  receiptPath,
  writeBundle,
} from "../../src/export/bundle.js";
import { resetDb } from "../helpers/db.js";
import fixture from "../fixtures/harvest-expense.json" with { type: "json" };

const WITH_RECEIPT = fixture.withReceipt.id;
const WITHOUT_RECEIPT = fixture.withoutReceipt.id;
const MISSING_RECEIPT = 1003;
const BYTES = Buffer.alloc(fixture.withReceipt.receipt.file_size, "%PDF-1.4 receipt bytes ");
const SHA = createHash("sha256").update(BYTES).digest("hex");

async function readZip(path: string): Promise<Map<string, Buffer>> {
  const zip = await yauzl.openPromise(path, { lazyEntries: true });
  const files = new Map<string, Buffer>();
  for await (const entry of zip.eachEntry()) {
    const chunks: Buffer[] = [];
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk as Buffer);
    files.set(entry.fileName, Buffer.concat(chunks));
  }
  return files;
}

const lines = (buf: Buffer | undefined): Record<string, unknown>[] =>
  (buf ?? Buffer.alloc(0))
    .toString("utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);

const manifestOf = (files: Map<string, Buffer>) =>
  JSON.parse(files.get("manifest.json")!.toString("utf8")) as Manifest;

async function storeReceipt(expenseId: number, bytes: Buffer, sha = SHA) {
  await q(
    `INSERT INTO expense_receipts
       (expense_id, file_name, content_type, file_size, sha256, content, downloaded_at)
     VALUES (@id, 'stock.pdf', 'application/pdf', @size, @sha, @content, now())`,
    { id: expenseId, size: bytes.length, sha, content: bytes },
  );
}

/** Two expenses (one with a stored receipt), 2,500 time entries, invoice + estimate children. */
async function seedFull() {
  await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [fixture.withReceipt, fixture.withoutReceipt]);
  await storeReceipt(WITH_RECEIPT, BYTES);
  await exec(`
    INSERT INTO time_entries (id, raw_json)
    SELECT g, jsonb_build_object('id', g) FROM generate_series(1, 2500) AS g
  `);
  // Via the fetcher: line items get invoice_id from the parent invoice.
  await upsertBatch(RESOURCES_BY_NAME.get("invoices")!, [
    { id: 42, number: "1007", line_items: [{ id: 501, kind: "Service", amount: 100 }] },
  ]);
  // Rows whose stored raw object lacks the parent key: export must add it.
  await exec(`
    INSERT INTO invoice_line_items (id, invoice_id, raw_json)
      VALUES (502, 42, '{"id": 502, "kind": "Product"}');
    INSERT INTO estimate_messages (id, estimate_id, raw_json)
      VALUES (701, 77, '{"id": 701, "subject": "Estimate #77"}');
  `);
}

/** sync_state as after a successful full `npm run fetch` of every exported resource. */
async function markFetched() {
  for (const resource of exportResources()) {
    await q(
      `INSERT INTO sync_state (resource, last_synced_at, last_full_sync_at)
       VALUES (@resource, now(), now())`,
      { resource },
    );
  }
}

let dir: string;

beforeEach(async () => {
  await resetDb();
  dir = mkdtempSync(join(tmpdir(), "hayloft-export-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
afterAll(async () => {
  await closePool();
});

describe("writeBundle", () => {
  it("writes a manifest with format, version and per-table counts", async () => {
    await seedFull();
    const out = join(dir, "export.zip");

    const returned = await writeBundle(out);
    const manifest = manifestOf(await readZip(out));

    expect(manifest).toEqual(returned);
    expect(manifest.format).toBe("hayloft-export");
    expect(manifest.format_version).toBe(1);
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
    expect(manifest.hayloft_version).toBe(pkg.version);
    expect(new Date(manifest.exported_at).toISOString()).toBe(manifest.exported_at);
    expect(Object.keys(manifest.tables)).toEqual(EXPORT_TABLES.map((t) => t.table));
    expect(manifest.tables.expenses).toBe(2);
    expect(manifest.tables.time_entries).toBe(2500);
    expect(manifest.tables.invoice_line_items).toBe(2);
    expect(manifest.tables.estimates).toBe(0);
  });

  it("exports every row of a table larger than one batch exactly once", async () => {
    await seedFull();
    const out = join(dir, "export.zip");

    await writeBundle(out);
    const rows = lines((await readZip(out)).get("data/time_entries.jsonl"));

    expect(rows).toHaveLength(2500);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2500);
  });

  it("adds the parent id to child rows", async () => {
    await seedFull();
    const out = join(dir, "export.zip");

    await writeBundle(out);
    const files = await readZip(out);

    const lineItems = lines(files.get("data/invoice_line_items.jsonl"));
    expect(lineItems.map((r) => [r.id, r.invoice_id])).toEqual([
      [501, 42],
      [502, 42],
    ]);
    const messages = lines(files.get("data/estimate_messages.jsonl"));
    expect(messages).toEqual([{ id: 701, subject: "Estimate #77", estimate_id: 77 }]);
  });

  it("exports each row as the raw Harvest object", async () => {
    await seedFull();
    const out = join(dir, "export.zip");

    await writeBundle(out);
    const expenses = lines((await readZip(out)).get("data/expenses.jsonl"));

    expect(expenses).toEqual([fixture.withReceipt, fixture.withoutReceipt]);
  });

  it("includes receipt files with matching sha256", async () => {
    await seedFull();
    const out = join(dir, "export.zip");

    const manifest = await writeBundle(out);
    const files = await readZip(out);

    expect(manifest.receipts).toEqual([
      {
        expense_id: WITH_RECEIPT,
        path: `receipts/${WITH_RECEIPT}/stock.pdf`,
        file_name: "stock.pdf",
        content_type: "application/pdf",
        sha256: SHA,
        size: BYTES.length,
      },
    ]);
    const file = files.get(`receipts/${WITH_RECEIPT}/stock.pdf`)!;
    expect(createHash("sha256").update(file).digest("hex")).toBe(manifest.receipts[0]!.sha256);
    expect(Buffer.compare(file, BYTES)).toBe(0);
  });

  it("lists expenses whose receipt was never downloaded", async () => {
    await seedFull();
    await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [
      { ...fixture.withReceipt, id: MISSING_RECEIPT },
    ]);
    const out = join(dir, "export.zip");

    const manifest = await writeBundle(out);

    expect(manifest.missing_receipts).toEqual([MISSING_RECEIPT]);
    expect(manifest.receipts.map((r) => r.expense_id)).toEqual([WITH_RECEIPT]);
  });

  it("treats a receipt changed in Harvest since download as missing", async () => {
    await seedFull();
    await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [
      { ...fixture.withReceipt, id: 1004 },
      { ...fixture.withReceipt, id: 1005 },
    ]);
    await storeReceipt(1004, BYTES);
    await storeReceipt(1005, BYTES);
    // Harvest now reports a different file for 1004 (size) and 1005 (name).
    await exec(`
      UPDATE expenses SET receipt = jsonb_set(receipt, '{file_size}', '2048') WHERE id = 1004;
      UPDATE expenses SET receipt = jsonb_set(receipt, '{file_name}', '"v2.pdf"') WHERE id = 1005;
    `);
    const out = join(dir, "export.zip");

    const manifest = await writeBundle(out);
    const names = [...(await readZip(out)).keys()];

    expect(manifest.missing_receipts).toEqual([1004, 1005]);
    expect(manifest.receipts.map((r) => r.expense_id)).toEqual([WITH_RECEIPT]);
    expect(names.filter((n) => n.startsWith("receipts/"))).toEqual([
      `receipts/${WITH_RECEIPT}/stock.pdf`,
    ]);
  });

  it("leaves out receipts Harvest removed and receipts of unknown expenses", async () => {
    await seedFull();
    await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [{ ...fixture.withReceipt, id: 1006 }]);
    await storeReceipt(1006, BYTES);
    // Harvest no longer has a receipt on 1006; 1007 is not an expense at all.
    await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [
      { ...fixture.withReceipt, id: 1006, receipt: null },
    ]);
    await storeReceipt(1007, BYTES);
    const out = join(dir, "export.zip");

    const manifest = await writeBundle(out);
    const names = [...(await readZip(out)).keys()];

    expect(manifest.receipts.map((r) => r.expense_id)).toEqual([WITH_RECEIPT]);
    expect(manifest.missing_receipts).toEqual([]);
    expect(names.filter((n) => n.startsWith("receipts/"))).toEqual([
      `receipts/${WITH_RECEIPT}/stock.pdf`,
    ]);
  });

  it("writes empty jsonl files for empty tables", async () => {
    const out = join(dir, "export.zip");

    const manifest = await writeBundle(out);
    const files = await readZip(out);

    for (const { table } of EXPORT_TABLES) {
      expect(files.has(`data/${table}.jsonl`)).toBe(true);
      expect(manifest.tables[table]).toBe(0);
    }
    expect(files.get("data/estimates.jsonl")!.length).toBe(0);
    expect(manifest.receipts).toEqual([]);
    expect(manifest.missing_receipts).toEqual([]);
  });

  it("exports nothing but the manifest, the listed tables and receipts", async () => {
    await seedFull();
    await exec(`
      INSERT INTO sync_state (resource, notes) VALUES ('expenses', 'x');
      INSERT INTO user_teammates (user_id, teammate_id, raw_json) VALUES (1, 2, '{}');
    `);
    const out = join(dir, "export.zip");

    await writeBundle(out);
    const names = [...(await readZip(out)).keys()].sort();

    expect(names).toEqual(
      [
        "manifest.json",
        ...EXPORT_TABLES.map((t) => `data/${t.table}.jsonl`),
        `receipts/${WITH_RECEIPT}/stock.pdf`,
      ].sort(),
    );
  });

  it("never includes Harvest credentials", async () => {
    await seedFull();
    const out = join(dir, "export.zip");

    await writeBundle(out);

    const secret = process.env.HARVEST_ACCESS_TOKEN!;
    expect(secret).toBe("tok_test_secret");
    expect(readFileSync(out).includes(secret)).toBe(false);
    for (const [name, bytes] of await readZip(out)) {
      expect(bytes.includes(secret), name).toBe(false);
    }
  });

  it("fails loudly on a row without raw_json and leaves no file behind", async () => {
    await seedFull();
    await exec("INSERT INTO clients (id, name) VALUES (9, 'No raw json')");
    const out = join(dir, "export.zip");

    await expect(writeBundle(out)).rejects.toThrow(/clients.*\b9\b/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("fails when a stored receipt no longer matches its sha256", async () => {
    await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [fixture.withReceipt]);
    await storeReceipt(WITH_RECEIPT, BYTES, "0".repeat(64));
    const out = join(dir, "export.zip");

    await expect(writeBundle(out)).rejects.toThrow(/sha256.*1001|1001.*sha256/);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("exportRows", () => {
  it("rejects tables that are not exported", async () => {
    const rows = exportRows("sync_state");
    await expect(rows.next()).rejects.toThrow(/sync_state/);
  });
});

describe("receiptPath", () => {
  it("makes safe, unique receipt paths", () => {
    expect(receiptPath(1, "../../etc/passwd")).toBe("receipts/1/passwd");
    expect(receiptPath(2, "a/b\\c.pdf")).toBe("receipts/2/c.pdf");
    expect(receiptPath(3, "")).toBe("receipts/3/receipt");
  });

  it("neutralises control characters, dot names and trailing separators", () => {
    expect(receiptPath(4, "in\u0000voice\n.pdf")).toBe("receipts/4/in_voice_.pdf");
    expect(receiptPath(5, ".hidden")).toBe("receipts/5/hidden");
    expect(receiptPath(6, "..")).toBe("receipts/6/receipt");
    expect(receiptPath(7, "folder/")).toBe("receipts/7/receipt");
    expect(receiptPath(8, "stock.pdf")).toBe("receipts/8/stock.pdf");
  });
});

describe("fetch status", () => {
  it("covers every exported resource; line items come with their parent", () => {
    expect(exportResources()).toEqual(
      EXPORT_TABLES.map((t) => t.table).filter((t) => !t.endsWith("_line_items")),
    );
  });

  it("reports resources whose last fetch failed or that were never fully fetched", async () => {
    await markFetched();
    await exec(`
      UPDATE sync_state SET last_error = 'Harvest 403 at /invoices/42/payments'
        WHERE resource = 'invoice_payments';
      UPDATE sync_state SET last_full_sync_at = NULL WHERE resource = 'expenses';
      DELETE FROM sync_state WHERE resource = 'time_entries';
    `);

    const status = await fetchStatus();

    expect(status.map((s) => s.resource)).toEqual(exportResources());
    expect(incompleteFetches(status)).toEqual([
      { resource: "expenses", reason: "never fully fetched" },
      { resource: "invoice_payments", reason: "last fetch failed: Harvest 403 at /invoices/42/payments" },
      { resource: "time_entries", reason: "never fetched" },
    ]);
  });

  it("finds nothing incomplete after a full fetch of everything", async () => {
    await markFetched();
    expect(incompleteFetches(await fetchStatus())).toEqual([]);
  });

  it("flags payments and messages fetched before their parent's latest fetch", async () => {
    await markFetched();
    // invoices: a later --mode sync run; estimates: a later full run.
    await exec(`
      UPDATE sync_state SET last_synced_at = now() + interval '1 minute'
        WHERE resource = 'invoices';
      UPDATE sync_state SET last_synced_at = now() + interval '1 minute',
                            last_full_sync_at = now() + interval '1 minute'
        WHERE resource = 'estimates';
    `);

    const incomplete = incompleteFetches(await fetchStatus());

    expect(incomplete.map((i) => i.resource)).toEqual([
      "invoice_payments",
      "invoice_messages",
      "estimate_messages",
    ]);
    expect(incomplete[0]!.reason).toMatch(/invoices/);
    expect(incomplete[2]!.reason).toMatch(/estimates/);
  });

  it("flags the payments and messages of an incomplete parent", async () => {
    await markFetched();
    await exec(`
      UPDATE sync_state SET last_error = 'Harvest 403 at /invoices' WHERE resource = 'invoices';
      DELETE FROM sync_state WHERE resource = 'estimates';
    `);

    const incomplete = incompleteFetches(await fetchStatus());

    expect(incomplete.map((i) => i.resource)).toEqual([
      "invoices",
      "invoice_payments",
      "invoice_messages",
      "estimates",
      "estimate_messages",
    ]);
    expect(incomplete[1]!.reason).toMatch(/invoices/);
  });

  it("does not flag resources whose dependsOn only orders the fetch", async () => {
    await markFetched();
    // expenses, projects, task_assignments, ... depend on these only for order.
    await exec(`
      UPDATE sync_state SET last_synced_at = now() + interval '1 minute',
                            last_full_sync_at = now() + interval '1 minute'
        WHERE resource IN ('clients', 'projects', 'tasks', 'users', 'expense_categories');
    `);

    expect(incompleteFetches(await fetchStatus())).toEqual([]);
  });

  it("knows exactly which resources are fetched per parent row", () => {
    expect(RESOURCES.filter((r) => r.perParent).map((r) => r.name)).toEqual([
      "user_teammates",
      "expense_receipts",
      "invoice_payments",
      "invoice_messages",
      "estimate_messages",
    ]);
    // An exported per-parent resource's parents must be checked by the export too.
    for (const name of exportResources()) {
      const def = RESOURCES_BY_NAME.get(name)!;
      if (!def.perParent) continue;
      expect(def.dependsOn?.length).toBeGreaterThan(0);
      for (const parent of def.dependsOn!) expect(exportResources()).toContain(parent);
    }
  });
});

describe("npm run export", () => {
  const runCli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/export/cli.ts", ...args], {
      encoding: "utf8",
      env: process.env,
      timeout: 60_000,
    });

  it("writes the bundle and prints table and receipt counts", async () => {
    await seedFull();
    await markFetched();
    const out = join(dir, "export.zip");

    const run = runCli("--out", out);

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/time_entries\s+2500/);
    expect(run.stdout).toMatch(/expenses\s+2/);
    expect(run.stdout).toMatch(/1 receipt/);
    expect(readdirSync(dir)).toEqual(["export.zip"]);
    expect(manifestOf(await readZip(out)).tables.time_entries).toBe(2500);
  });

  it("prints the fetch status of every exported resource", async () => {
    await seedFull();
    await markFetched();

    const run = runCli("--out", join(dir, "export.zip"));

    expect(run.status, run.stderr).toBe(0);
    for (const resource of exportResources()) {
      expect(run.stdout).toMatch(new RegExp(`^\\s+${resource}\\s+fully fetched \\d{4}-`, "m"));
    }
  });

  it("refuses before writing anything while a fetch failed or never completed", async () => {
    await seedFull();
    await markFetched();
    await exec(`
      UPDATE sync_state SET last_error = 'Harvest 403 at /invoices/42/payments'
        WHERE resource = 'invoice_payments';
      DELETE FROM sync_state WHERE resource = 'estimates';
    `);
    const out = join(dir, "export.zip");
    writeFileSync(out, "previous export");

    const run = runCli("--out", out);

    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(/invoice_payments\s+last fetch failed: Harvest 403/);
    expect(run.stdout).toMatch(/estimates\s+never fetched/);
    expect(run.stdout).toMatch(/estimate_messages\s+.*estimates/);
    expect(run.stderr).toContain("3 resource(s) not completely fetched");
    expect(run.stderr).toContain(
      "run: npm run fetch -- --resource invoice_payments,estimates,estimate_messages",
    );
    // A 404 may be a record deleted in Harvest.
    expect(run.stderr).toMatch(/404[^]*"Deleted records" in docs\/export-format\.md/);
    expect(run.stderr).toContain("--allow-incomplete-fetch");
    expect(run.stdout).not.toMatch(/Exporting to/);
    expect(readFileSync(out, "utf8")).toBe("previous export");
    expect(readdirSync(dir)).toEqual(["export.zip"]);
  });

  it("names each resource and fetches parents before their per-parent children", async () => {
    await seedFull();
    await markFetched();
    await exec(`
      UPDATE sync_state SET last_error = 'Harvest 403 at /invoices' WHERE resource = 'invoices';
      UPDATE sync_state SET last_full_sync_at = NULL
        WHERE resource IN ('users', 'roles');
    `);

    const run = runCli("--out", join(dir, "export.zip"));

    expect(run.status).toBe(1);
    expect(run.stderr).toContain("5 resource(s) not completely fetched");
    for (const r of ["roles", "users", "invoices", "invoice_payments", "invoice_messages"]) {
      expect(run.stderr).toMatch(new RegExp(`^\\s+- ${r}: \\S`, "m"));
    }
    // Fetch order: roles before users, invoices before its payments and messages.
    expect(run.stderr).toContain(
      "run: npm run fetch -- --resource roles,users,invoices,invoice_payments,invoice_messages",
    );
    expect(run.stderr).toMatch(/simplest.*: npm run fetch$/im);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses a database that was never fetched", async () => {
    await seedFull();

    const run = runCli("--out", join(dir, "export.zip"));

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`${exportResources().length} resource(s) not completely fetched`);
    expect(run.stderr).toMatch(/run: npm run fetch$/m);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("writes the bundle anyway with --allow-incomplete-fetch", async () => {
    await seedFull();
    await markFetched();
    await exec("UPDATE sync_state SET last_error = 'Harvest 500' WHERE resource = 'time_entries'");
    const out = join(dir, "export.zip");

    const run = runCli("--out", out, "--allow-incomplete-fetch");

    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toMatch(/1 resource\(s\) not completely fetched.*time_entries/);
    expect(run.stderr).toContain("--allow-incomplete-fetch");
    expect(manifestOf(await readZip(out)).tables.time_entries).toBe(2500);
    expect(readdirSync(dir)).toEqual(["export.zip"]);
  });

  it("names both problems when receipts are missing and a fetch failed", async () => {
    await seedFull();
    await markFetched();
    await exec("UPDATE sync_state SET last_error = 'Harvest 500' WHERE resource = 'clients'");
    await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [
      { ...fixture.withReceipt, id: MISSING_RECEIPT },
    ]);

    const run = runCli("--out", join(dir, "export.zip"), "--allow-incomplete-fetch");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(String(MISSING_RECEIPT));

    const both = runCli("--out", join(dir, "export.zip"));
    expect(both.status).toBe(1);
    expect(both.stderr).toContain("run: npm run fetch -- --resource clients");
    expect(both.stderr).toContain("run: npm run fetch -- --resource expense_receipts");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses when receipts are missing and leaves --out untouched", async () => {
    await seedFull();
    await markFetched();
    await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [
      { ...fixture.withReceipt, id: MISSING_RECEIPT },
    ]);
    const out = join(dir, "export.zip");
    writeFileSync(out, "previous export");

    const run = runCli("--out", out);

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(String(MISSING_RECEIPT));
    expect(run.stderr).toContain("run: npm run fetch -- --resource expense_receipts");
    expect(readFileSync(out, "utf8")).toBe("previous export");
    expect(readdirSync(dir)).toEqual(["export.zip"]);
  });

  it("refuses missing receipts before writing anything", async () => {
    await seedFull();
    await markFetched();
    await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [
      { ...fixture.withReceipt, id: MISSING_RECEIPT },
    ]);
    const out = join(dir, "export.zip");
    const created: string[] = [];
    const watcher = watch(dir, (_event, name) => {
      if (name) created.push(String(name));
    });

    const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (done) => {
        const child = spawn(process.execPath, ["--import", "tsx", "src/export/cli.ts", "--out", out], {
          env: process.env,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("close", (status) => done({ status, stdout, stderr }));
      },
    );
    // Let any queued watch events arrive before checking.
    await new Promise((r) => setTimeout(r, 100));
    watcher.close();

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(String(MISSING_RECEIPT));
    expect(run.stderr).toContain("run: npm run fetch -- --resource expense_receipts");
    expect(run.stdout).not.toMatch(/Exporting to/);
    expect(created).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("writes the bundle anyway with --allow-missing-receipts", async () => {
    await seedFull();
    await markFetched();
    await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [
      { ...fixture.withReceipt, id: MISSING_RECEIPT },
    ]);
    const out = join(dir, "export.zip");

    const run = runCli("--out", out, "--allow-missing-receipts");

    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain(String(MISSING_RECEIPT));
    expect(manifestOf(await readZip(out)).missing_receipts).toEqual([MISSING_RECEIPT]);
    expect(readdirSync(dir)).toEqual(["export.zip"]);
  });

  it("fails without leaving a file when the export breaks mid-write", async () => {
    await seedFull();
    await markFetched();
    await exec("INSERT INTO clients (id, name) VALUES (9, 'No raw json')");
    const out = join(dir, "export.zip");

    const run = runCli("--out", out);

    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/clients/);
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });
});
