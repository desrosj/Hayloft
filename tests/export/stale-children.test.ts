import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePool, q } from "../../src/lib/db.js";
import { RESOURCES_BY_NAME } from "../../src/fetcher/resources.js";
import { runResource } from "../../src/fetcher/runner.js";
import { fetchStatus, incompleteFetches } from "../../src/export/bundle.js";
import { exportResources } from "../../src/export/tables.js";
import { resetDb } from "../helpers/db.js";

/**
 * Payments and messages are fetched per invoice already in the archive. If
 * the invoices fetch failed, they were fetched over a stale (here: empty)
 * invoice list, and re-fetching only the invoices must not make the export
 * pass without them.
 */

const CHILDREN = ["invoice_payments", "invoice_messages"];

const run = (name: string) => runResource({ def: RESOURCES_BY_NAME.get(name)!, mode: "full" });

const runExport = (out: string) =>
  spawnSync(process.execPath, ["--import", "tsx", "src/export/cli.ts", "--out", out], {
    encoding: "utf8",
    env: process.env,
    timeout: 60_000,
  });

/** Stubs Harvest: `bodies[path]` is the single page returned; other paths answer `status`. */
function stubApi(bodies: Record<string, Record<string, unknown>>, status = 404) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const path = new URL(String(input)).pathname.replace(/^\/v2/, "");
      const body = bodies[path];
      if (!body) return new Response("refused", { status });
      return Response.json({ ...body, page: 1, total_pages: 1, next_page: null });
    }),
  );
}

/** sync_state rows set at distinct, increasing times (millisecond resolution). */
const tick = () => new Promise((r) => setTimeout(r, 5));

let dir: string;

beforeEach(async () => {
  await resetDb();
  dir = mkdtempSync(join(tmpdir(), "hayloft-stale-children-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});
afterAll(async () => {
  await closePool();
});

describe("children fetched over a stale parent list", () => {
  it("keeps refusing after only the parent is re-fetched, until the children are too", async () => {
    // `npm run fetch`: everything else succeeds ...
    for (const resource of exportResources()) {
      if (resource === "invoices" || CHILDREN.includes(resource)) continue;
      await q(
        `INSERT INTO sync_state (resource, last_synced_at, last_full_sync_at)
         VALUES (@resource, now(), now())`,
        { resource },
      );
    }
    // ... invoices answers 403 (the fetch CLI skips it and carries on) ...
    stubApi({}, 403);
    await expect(run("invoices")).rejects.toThrow(/403/);
    // ... and payments and messages run over zero invoices.
    for (const child of CHILDREN) await run(child);

    expect(incompleteFetches(await fetchStatus()).map((i) => i.resource)).toEqual([
      "invoices",
      ...CHILDREN,
    ]);

    // The token is fixed and only the invoices are fetched again.
    await tick();
    stubApi({ "/invoices": { invoices: [{ id: 42 }] } });
    await run("invoices");

    const stale = incompleteFetches(await fetchStatus());
    expect(stale.map((i) => i.resource)).toEqual(CHILDREN);
    const refused = runExport(join(dir, "export.zip"));
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(`not completely fetched from Harvest: ${CHILDREN.join(", ")}`);
    expect(refused.stderr).toContain(`run: npm run fetch -- --resource ${CHILDREN.join(",")}`);

    // Then the payments and messages too.
    await tick();
    stubApi({
      "/invoices/42/payments": { invoice_payments: [{ id: 1 }] },
      "/invoices/42/messages": { invoice_messages: [{ id: 2 }] },
    });
    for (const child of CHILDREN) await run(child);

    expect(incompleteFetches(await fetchStatus())).toEqual([]);
    const exported = runExport(join(dir, "export.zip"));
    expect(exported.status, exported.stderr).toBe(0);
    expect(exported.stdout).toMatch(/invoice_payments\s+1/);
    expect(exported.stdout).toMatch(/invoice_messages\s+1/);
  });
});
