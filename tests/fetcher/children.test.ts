import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yauzl from "yauzl";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePool, exec, q, qOne } from "../../src/lib/db.js";
import { RESOURCES_BY_NAME } from "../../src/fetcher/resources.js";
import { runResource } from "../../src/fetcher/runner.js";
import { upsertBatch } from "../../src/fetcher/upsert.js";
import { fetchStatus, incompleteFetches, writeBundle } from "../../src/export/bundle.js";
import { resetDb } from "../helpers/db.js";

/**
 * Child rows (line items, payments, messages) that Harvest no longer lists
 * for a re-fetched parent must disappear from the archive and the export.
 */

const ids = async (table: string, parentKey: string, parentId: number) =>
  (
    await q<{ id: number }>(`SELECT id FROM ${table} WHERE ${parentKey} = @p ORDER BY id`, {
      p: parentId,
    })
  ).map((r) => r.id);

async function exportedIds(table: string): Promise<number[]> {
  const dir = mkdtempSync(join(tmpdir(), "hayloft-children-"));
  try {
    const out = join(dir, "export.zip");
    await writeBundle(out);
    const zip = await yauzl.openPromise(out, { lazyEntries: true });
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName !== `data/${table}.jsonl`) continue;
      const chunks: Buffer[] = [];
      for await (const c of await zip.openReadStreamPromise(entry)) chunks.push(c as Buffer);
      return Buffer.concat(chunks)
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as { id: number }).id);
    }
    throw new Error(`data/${table}.jsonl not in the export`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Stubs the Harvest API: `pages[path]` is the list of pages returned for that path. */
function stubApi(pages: Record<string, Record<string, unknown>[]>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      const path = url.pathname.replace(/^\/v2/, "");
      const list = pages[path];
      if (!list) return new Response("not found", { status: 404 });
      const n = Number(url.searchParams.get("page") ?? "1");
      const body = {
        ...list[n - 1],
        page: n,
        total_pages: list.length,
        total_entries: 0,
        per_page: 100,
        next_page: n < list.length ? n + 1 : null,
        previous_page: n > 1 ? n - 1 : null,
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

const run = (name: string) =>
  runResource({ def: RESOURCES_BY_NAME.get(name)!, mode: "full" });

beforeEach(async () => {
  await resetDb();
});
afterEach(() => {
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await closePool();
});

describe("line items embedded in a re-fetched parent", () => {
  it("drops invoice line items Harvest removed, in the table and the export", async () => {
    const invoices = RESOURCES_BY_NAME.get("invoices")!;
    await upsertBatch(invoices, [
      { id: 42, line_items: [{ id: 501 }, { id: 502 }] },
      { id: 43, line_items: [{ id: 601 }] },
    ]);

    await upsertBatch(invoices, [{ id: 42, line_items: [{ id: 501, amount: 5 }] }]);

    expect(await ids("invoice_line_items", "invoice_id", 42)).toEqual([501]);
    expect(await ids("invoice_line_items", "invoice_id", 43)).toEqual([601]);
    expect(await exportedIds("invoice_line_items")).toEqual([501, 601]);
  });

  it("drops all line items when Harvest lists none", async () => {
    const invoices = RESOURCES_BY_NAME.get("invoices")!;
    await upsertBatch(invoices, [{ id: 42, line_items: [{ id: 501 }] }]);

    await upsertBatch(invoices, [{ id: 42, line_items: [] }]);

    expect(await ids("invoice_line_items", "invoice_id", 42)).toEqual([]);
  });

  it("keeps line items when the parent arrives without a line_items list", async () => {
    const invoices = RESOURCES_BY_NAME.get("invoices")!;
    await upsertBatch(invoices, [{ id: 42, line_items: [{ id: 501 }] }]);

    await upsertBatch(invoices, [{ id: 42, number: "1007" }]);

    expect(await ids("invoice_line_items", "invoice_id", 42)).toEqual([501]);
  });

  it("drops estimate line items Harvest removed", async () => {
    const estimates = RESOURCES_BY_NAME.get("estimates")!;
    await upsertBatch(estimates, [{ id: 77, line_items: [{ id: 801 }, { id: 802 }] }]);

    await upsertBatch(estimates, [{ id: 77, line_items: [{ id: 802 }] }]);

    expect(await ids("estimate_line_items", "estimate_id", 77)).toEqual([802]);
    expect(await exportedIds("estimate_line_items")).toEqual([802]);
  });
});

describe("children fetched per parent", () => {
  beforeEach(async () => {
    await upsertBatch(RESOURCES_BY_NAME.get("invoices")!, [{ id: 42 }, { id: 43 }]);
    await upsertBatch(RESOURCES_BY_NAME.get("estimates")!, [{ id: 77 }]);
  });

  it("drops invoice payments Harvest removed, in the table and the export", async () => {
    stubApi({
      "/invoices/42/payments": [{ invoice_payments: [{ id: 1 }] }, { invoice_payments: [{ id: 2 }] }],
      "/invoices/43/payments": [{ invoice_payments: [{ id: 3 }] }],
    });
    await run("invoice_payments");
    expect(await ids("invoice_payments", "invoice_id", 42)).toEqual([1, 2]);

    stubApi({
      "/invoices/42/payments": [{ invoice_payments: [] }, { invoice_payments: [{ id: 2 }] }],
      "/invoices/43/payments": [{ invoice_payments: [{ id: 3 }] }],
    });
    await run("invoice_payments");

    expect(await ids("invoice_payments", "invoice_id", 42)).toEqual([2]);
    expect(await ids("invoice_payments", "invoice_id", 43)).toEqual([3]);
    expect(await exportedIds("invoice_payments")).toEqual([2, 3]);
  });

  it("drops invoice and estimate messages Harvest removed", async () => {
    stubApi({
      "/invoices/42/messages": [{ invoice_messages: [{ id: 11 }, { id: 12 }] }],
      "/invoices/43/messages": [{ invoice_messages: [] }],
      "/estimates/77/messages": [{ estimate_messages: [{ id: 21 }, { id: 22 }] }],
    });
    await run("invoice_messages");
    await run("estimate_messages");

    stubApi({
      "/invoices/42/messages": [{ invoice_messages: [{ id: 12 }] }],
      "/invoices/43/messages": [{ invoice_messages: [] }],
      "/estimates/77/messages": [{ estimate_messages: [] }],
    });
    await run("invoice_messages");
    await run("estimate_messages");

    expect(await ids("invoice_messages", "invoice_id", 42)).toEqual([12]);
    expect(await ids("estimate_messages", "estimate_id", 77)).toEqual([]);
  });

  it("keeps a parent's children when a page comes back without the list", async () => {
    stubApi({
      "/invoices/42/payments": [{ invoice_payments: [{ id: 1 }, { id: 2 }] }],
      "/invoices/43/payments": [{ invoice_payments: [] }],
    });
    await run("invoice_payments");

    stubApi({
      "/invoices/42/payments": [{ invoice_payments: [{ id: 1 }] }, { unexpected: true }],
      "/invoices/43/payments": [{ invoice_payments: [] }],
    });
    await run("invoice_payments");

    expect(await ids("invoice_payments", "invoice_id", 42)).toEqual([1, 2]);
  });

  it("keeps a parent's children when fetching them fails part-way", async () => {
    stubApi({
      "/invoices/42/payments": [{ invoice_payments: [{ id: 1 }, { id: 2 }] }],
      "/invoices/43/payments": [{ invoice_payments: [] }],
    });
    await run("invoice_payments");

    // Page 1 says there is a page 2, which then 404s.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = new URL(String(input));
        if (url.searchParams.get("page") === "1" && url.pathname.endsWith("/42/payments")) {
          return Response.json({ invoice_payments: [{ id: 1 }], next_page: 2, total_pages: 2 });
        }
        return new Response("not found", { status: 404 });
      }),
    );
    await expect(run("invoice_payments")).rejects.toThrow(/404/);

    expect(await ids("invoice_payments", "invoice_id", 42)).toEqual([1, 2]);
  });
});

describe("children of a parent deleted in Harvest", () => {
  const state = (resource: string) =>
    qOne<{ last_error: string | null; last_full_sync_at: Date | null; notes: string | null }>(
      "SELECT last_error, last_full_sync_at, notes FROM sync_state WHERE resource = @resource",
      { resource },
    );

  beforeEach(async () => {
    // Invoices 42, 43, 44 and estimates 77, 78, fully fetched an hour ago.
    await upsertBatch(RESOURCES_BY_NAME.get("invoices")!, [{ id: 42 }, { id: 43 }, { id: 44 }]);
    await upsertBatch(RESOURCES_BY_NAME.get("estimates")!, [{ id: 77 }, { id: 78 }]);
    await exec(`
      INSERT INTO sync_state (resource, last_synced_at, last_full_sync_at)
      SELECT r, now() - interval '1 hour', now() - interval '1 hour'
        FROM unnest(ARRAY['invoices', 'estimates']) AS r;
      INSERT INTO invoice_payments (id, invoice_id, raw_json) VALUES (9, 43, '{"id": 9}');
    `);
  });

  it("skips an invoice that 404s, fetches the others and notes the skipped id", async () => {
    // /invoices/43/payments and /invoices/43 itself answer 404.
    stubApi({
      "/invoices/42/payments": [{ invoice_payments: [{ id: 1 }] }],
      "/invoices/44/payments": [{ invoice_payments: [{ id: 3 }] }],
    });

    const result = await run("invoice_payments");

    expect(await ids("invoice_payments", "invoice_id", 42)).toEqual([1]);
    expect(await ids("invoice_payments", "invoice_id", 44)).toEqual([3]);
    // Hayloft never deletes the local parent or its children.
    expect(await ids("invoice_payments", "invoice_id", 43)).toEqual([9]);
    expect(await q("SELECT id FROM invoices WHERE id = 43")).toHaveLength(1);
    const s = await state("invoice_payments");
    expect(s).toMatchObject({ last_error: null, last_full_sync_at: expect.any(Date) });
    expect(s!.notes).toBe("Skipped 1 invoice deleted in Harvest: 43");
    expect(result.notes).toBe(s!.notes);
    const incomplete = incompleteFetches(await fetchStatus()).map((i) => i.resource);
    expect(incomplete).not.toContain("invoice_payments");
  });

  it("notes every skipped parent, for invoice and estimate messages alike", async () => {
    stubApi({
      "/invoices/44/messages": [{ invoice_messages: [{ id: 11 }] }],
      "/estimates/77/messages": [{ estimate_messages: [{ id: 21 }] }],
    });

    await run("invoice_messages");
    await run("estimate_messages");

    expect(await ids("invoice_messages", "invoice_id", 44)).toEqual([11]);
    expect(await ids("estimate_messages", "estimate_id", 77)).toEqual([21]);
    expect((await state("invoice_messages"))!.notes).toBe(
      "Skipped 2 invoices deleted in Harvest: 42, 43",
    );
    expect((await state("estimate_messages"))!.notes).toBe(
      "Skipped 1 estimate deleted in Harvest: 78",
    );
    const incomplete = incompleteFetches(await fetchStatus()).map((i) => i.resource);
    expect(incomplete).not.toContain("invoice_messages");
    expect(incomplete).not.toContain("estimate_messages");

    // A later run with nothing skipped clears the note.
    stubApi({
      "/invoices/42/messages": [{ invoice_messages: [] }],
      "/invoices/43/messages": [{ invoice_messages: [] }],
      "/invoices/44/messages": [{ invoice_messages: [{ id: 11 }] }],
    });
    const again = await run("invoice_messages");
    expect(again.notes).toBeUndefined();
    expect((await state("invoice_messages"))!.notes).toBeNull();
  });

  it("fails the resource when the parent still exists in Harvest", async () => {
    stubApi({
      "/invoices/42/payments": [{ invoice_payments: [{ id: 1 }] }],
      "/invoices/43": [{ id: 43 }],
      "/invoices/44/payments": [{ invoice_payments: [{ id: 3 }] }],
    });

    await expect(run("invoice_payments")).rejects.toThrow(/404 at \/invoices\/43\/payments/);

    expect((await state("invoice_payments"))!.last_error).toMatch(/404/);
    const incomplete = incompleteFetches(await fetchStatus()).map((i) => i.resource);
    expect(incomplete).toContain("invoice_payments");
  });

  it("fails the resource on a 500 for one parent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/43/payments")) return new Response("oops", { status: 500 });
        return Response.json({ invoice_payments: [], next_page: null });
      }),
    );
    // harvestFetch waits 1-15 s between 5xx retries: skip those waits. (Fake
    // timers would also fire the pool's 30 s idle timeout mid-run.)
    const realSetTimeout = globalThis.setTimeout;
    const quick = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: () => void, ms?: number) =>
        realSetTimeout(fn, ms !== undefined && ms <= 15_000 ? 0 : ms)) as typeof setTimeout);
    try {
      await expect(run("invoice_payments")).rejects.toThrow(/500 at \/invoices\/43\/payments/);
    } finally {
      quick.mockRestore();
    }

    const s = await state("invoice_payments");
    expect(s!.last_error).toMatch(/500/);
    expect(s!.notes).toBeNull();
    const incomplete = incompleteFetches(await fetchStatus()).map((i) => i.resource);
    expect(incomplete).toContain("invoice_payments");
  });
});
