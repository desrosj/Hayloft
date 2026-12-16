import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, exec, q, qScalar } from "../../src/lib/db.js";
import { RESOURCES_BY_NAME } from "../../src/fetcher/resources.js";
import { upsertBatch } from "../../src/fetcher/upsert.js";
import { resetDb } from "../helpers/db.js";
import fixture from "../fixtures/harvest-expense.json" with { type: "json" };

const runCli = (...args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", "src/fetcher/cli.ts", ...args], {
    encoding: "utf8",
    env: process.env,
    timeout: 60_000,
  });

beforeEach(async () => {
  await resetDb();
});
afterAll(async () => {
  await closePool();
});

describe("npm run fetch --dry-run", () => {
  it("writes nothing, even with --reset-resource", async () => {
    await upsertBatch(RESOURCES_BY_NAME.get("clients")!, [{ id: 3, name: "Acme" }]);
    await exec(`
      INSERT INTO sync_state (resource, last_full_sync_at) VALUES ('clients', now());
      DROP TABLE roles;
    `);

    const run = runCli("--reset-resource", "clients", "--dry-run");

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/would wipe.*clients/i);
    expect(await qScalar<number>("SELECT count(*)::int FROM clients")).toBe(1);
    expect(await qScalar<number>("SELECT count(*)::int FROM sync_state")).toBe(1);
    expect(await qScalar<number>("SELECT count(*)::int FROM fetch_runs")).toBe(0);
    // Not even the schema is migrated.
    expect(await qScalar<string | null>("SELECT to_regclass('roles')::text")).toBeNull();
  });

  it("still rejects an unknown --reset-resource", () => {
    const run = runCli("--reset-resource", "nope", "--dry-run");

    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Unknown resource: nope");
  });
});

describe("npm run fetch with receipt failures", () => {
  it("records the run as an error naming the failure count", async () => {
    // Nothing listens on port 9: the download fails without reaching Harvest.
    await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [
      {
        ...fixture.withReceipt,
        receipt: { ...fixture.withReceipt.receipt, url: "http://127.0.0.1:9/receipt.pdf" },
      },
    ]);

    const run = runCli("--resource", "expense_receipts", "--no-search-index");

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`expense ${fixture.withReceipt.id}`);
    const runs = await q<{ status: string; error: string | null; ended_at: Date | null }>(
      "SELECT status, error, ended_at FROM fetch_runs",
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "error", ended_at: expect.any(Date) });
    expect(runs[0]!.error).toMatch(/\b1 receipt\(s\) failed to download/);
  });
});

describe("npm run fetch with an invoice deleted in Harvest", () => {
  it("fetches the other invoices' payments and names the skipped one in the summary", async () => {
    await upsertBatch(RESOURCES_BY_NAME.get("invoices")!, [{ id: 42 }, { id: 43 }]);
    const dir = mkdtempSync(join(tmpdir(), "hayloft-fetch-cli-"));
    try {
      // Invoice 43 and its payments answer 404: deleted in Harvest.
      const stub = join(dir, "harvest.json");
      writeFileSync(
        stub,
        JSON.stringify({
          "/invoices/42/payments": { body: { invoice_payments: [{ id: 1 }], next_page: null } },
        }),
      );

      const run = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--import",
          "./tests/helpers/harvest-stub.ts",
          "src/fetcher/cli.ts",
          "--resource",
          "invoice_payments",
          "--no-search-index",
        ],
        {
          encoding: "utf8",
          env: { ...process.env, HAYLOFT_TEST_HARVEST_STUB: stub },
          timeout: 60_000,
        },
      );

      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("invoice_payments: Skipped 1 invoice deleted in Harvest: 43");
      expect(await qScalar<number>("SELECT count(*)::int FROM invoice_payments")).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
