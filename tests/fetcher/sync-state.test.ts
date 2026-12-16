import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePool, exec, qOne } from "../../src/lib/db.js";
import { RESOURCES_BY_NAME } from "../../src/fetcher/resources.js";
import { runResource } from "../../src/fetcher/runner.js";
import { upsertBatch } from "../../src/fetcher/upsert.js";
import { resetDb } from "../helpers/db.js";

/**
 * The export trusts sync_state to tell whether a resource was fetched
 * completely, so every resource must record a failed fetch there.
 */

const state = (resource: string) =>
  qOne<{ last_error: string | null; last_full_sync_at: Date | null; total_records: number }>(
    "SELECT last_error, last_full_sync_at, total_records FROM sync_state WHERE resource = @resource",
    { resource },
  );

const run = (name: string) => runResource({ def: RESOURCES_BY_NAME.get(name)!, mode: "full" });

beforeEach(async () => {
  await resetDb();
});
afterEach(() => {
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await closePool();
});

describe("sync_state after a failed fetch", () => {
  it("records the error of a per-parent child resource, keeping its earlier full fetch", async () => {
    await upsertBatch(RESOURCES_BY_NAME.get("invoices")!, [{ id: 42 }]);
    await exec(`
      INSERT INTO sync_state (resource, last_synced_at, last_full_sync_at, total_records)
      VALUES ('invoice_payments', now(), '2026-01-01T00:00:00Z', 7)
    `);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("forbidden", { status: 403 })));

    await expect(run("invoice_payments")).rejects.toThrow(/403/);

    const s = await state("invoice_payments");
    expect(s!.last_error).toMatch(/403/);
    expect(s!.last_full_sync_at!.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(s!.total_records).toBe(7);
  });

  it("records the error of estimate messages and of the company singleton", async () => {
    await upsertBatch(RESOURCES_BY_NAME.get("estimates")!, [{ id: 77 }]);
    // (A 404 for an estimate's messages means the estimate was deleted: see children.test.ts.)
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 403 })));

    await expect(run("estimate_messages")).rejects.toThrow(/403/);
    await expect(run("company")).rejects.toThrow(/403/);

    expect((await state("estimate_messages"))!.last_error).toMatch(/403/);
    expect((await state("company"))!.last_error).toMatch(/403/);
  });

  it("clears the error on the next successful fetch", async () => {
    await upsertBatch(RESOURCES_BY_NAME.get("invoices")!, [{ id: 42 }]);
    await exec(
      "INSERT INTO sync_state (resource, last_error) VALUES ('invoice_payments', 'Harvest 403')",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ invoice_payments: [{ id: 1 }], next_page: null })),
    );

    await run("invoice_payments");

    const s = await state("invoice_payments");
    expect(s!.last_error).toBeNull();
    expect(s!.last_full_sync_at).toBeInstanceOf(Date);
  });
});
