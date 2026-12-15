import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, exec, getPool, named, q } from "../../src/lib/db.js";
import { missingReceipts } from "../../src/export/bundle.js";
import { demoPdf, seedDemoExpenses } from "../../src/scripts/demo-expenses.js";
import { resetDb } from "../helpers/db.js";

async function upsert(table: string, row: Record<string, unknown>) {
  const cols = Object.keys(row);
  const { text, values } = named(
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((c) => `@${c}`).join(", ")})
     ON CONFLICT (id) DO NOTHING`,
    row,
  );
  await getPool().query(text, values);
}

const run = () =>
  seedDemoExpenses({
    upsert,
    rand: () => 0.5,
    userIds: [101, 102],
    projects: [
      { id: 301, client_id: 201 },
      { id: 303, client_id: 202 },
    ],
    invoices: [
      { id: 60_000, client_id: 201 },
      { id: 60_001, client_id: 202 },
    ],
    daysAgo: (n) => new Date(Date.UTC(2026, 0, 1) - n * 86_400_000),
  });

describe("seedDemoExpenses", () => {
  beforeAll(async () => {
    await resetDb();
  });
  afterAll(async () => {
    await exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await closePool();
  });

  it("seeds 5 categories, 20 expenses, 3 receipt records and 2 stored files", async () => {
    const out = await run();
    expect(out).toEqual({ expenses: 20, receiptsStored: 2 });
    const count = async (sql: string) => (await q<{ n: number }>(sql))[0]!.n;
    expect(await count("SELECT count(*)::int n FROM expense_categories")).toBe(5);
    expect(await count("SELECT count(*)::int n FROM expenses")).toBe(20);
    expect(await count("SELECT count(*)::int n FROM expenses WHERE receipt IS NOT NULL")).toBe(3);
    expect(await count("SELECT count(*)::int n FROM expense_receipts")).toBe(2);
    expect(await count("SELECT count(*)::int n FROM expenses WHERE invoice_id IS NOT NULL")).toBeGreaterThan(0);
  });

  it("leaves exactly one receipt missing for the export, with correct hashes", async () => {
    expect(await missingReceipts()).toHaveLength(1);
    const rows = await q<{ expense_id: number; sha256: string; file_size: number; content: Buffer }>(
      "SELECT expense_id, sha256, file_size, content FROM expense_receipts",
    );
    for (const r of rows) {
      expect(r.sha256).toBe(createHash("sha256").update(r.content).digest("hex"));
      expect(r.content.equals(demoPdf(r.expense_id))).toBe(true);
      expect(Number(r.file_size)).toBe(r.content.length);
    }
  });

  it("is idempotent", async () => {
    await run();
    expect((await q<{ n: number }>("SELECT count(*)::int n FROM expenses"))[0]!.n).toBe(20);
    expect(await missingReceipts()).toHaveLength(1);
  });
});
