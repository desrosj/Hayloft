import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePool, exec, qOne } from "../../src/lib/db.js";
import { RESOURCES_BY_NAME } from "../../src/fetcher/resources.js";
import { runResource } from "../../src/fetcher/runner.js";
import { upsertBatch } from "../../src/fetcher/upsert.js";
import { downloadReceipts } from "../../src/fetcher/receipts.js";
import { resetDb } from "../helpers/db.js";
import fixture from "../fixtures/harvest-expense.json" with { type: "json" };

const EXPENSE_ID = fixture.withReceipt.id;
const URL_A = fixture.withReceipt.receipt.url;
const URL_B = "https://example.harvestapp.com/expenses/1001/receipt?fresh=1";
const API_EXPENSE = `https://api.harvestapp.com/v2/expenses/${EXPENSE_ID}`;
// Must be fixture.withReceipt.receipt.file_size (1234) bytes: sizes are checked.
const BYTES = Buffer.alloc(fixture.withReceipt.receipt.file_size, "%PDF-1.4 receipt bytes ");

interface Call {
  url: string;
  headers: Headers;
}

/** Stubs global fetch; `handler` decides the response from URL + whether auth was sent. */
function stubFetch(handler: (url: string, authed: boolean) => Response) {
  const calls: Call[] = [];
  const mock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, headers });
    return handler(url, headers.has("authorization"));
  });
  vi.stubGlobal("fetch", mock);
  return { mock, calls };
}

const file = (bytes: Buffer = BYTES) => new Response(new Uint8Array(bytes), { status: 200 });
const status = (code: number) => new Response("nope", { status: code });
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

async function seed(...expenses: Record<string, unknown>[]) {
  await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, expenses);
}

beforeEach(async () => {
  await resetDb();
});
afterEach(() => {
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await closePool();
});

describe("downloadReceipts", () => {
  it("downloads a receipt and stores bytes + sha256", async () => {
    await seed(fixture.withReceipt);
    const { calls } = stubFetch((url) => (url === URL_A ? file() : status(500)));

    const res = await downloadReceipts();

    expect(res).toEqual({ downloaded: 1, skipped: 0, failed: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.has("authorization")).toBe(false);
    const row = await qOne<Record<string, unknown>>(
      "SELECT * FROM expense_receipts WHERE expense_id = @id",
      { id: EXPENSE_ID },
    );
    expect(Buffer.compare(row!.content as Buffer, Buffer.from(BYTES))).toBe(0);
    expect(row!.sha256).toBe(createHash("sha256").update(BYTES).digest("hex"));
    expect(row).toMatchObject({
      file_name: "stock.pdf",
      file_size: 1234,
      content_type: "application/pdf",
    });
    expect(row!.downloaded_at).toBeInstanceOf(Date);
  });

  it("skips expenses without a receipt", async () => {
    await seed(fixture.withoutReceipt);
    const { mock } = stubFetch(() => file());

    const res = await downloadReceipts();

    expect(res).toEqual({ downloaded: 0, skipped: 0, failed: [] });
    expect(mock).not.toHaveBeenCalled();
  });

  it("does not re-download an unchanged receipt", async () => {
    await seed(fixture.withReceipt);
    const { mock } = stubFetch(() => file());

    await downloadReceipts();
    const second = await downloadReceipts();

    expect(second).toEqual({ downloaded: 0, skipped: 1, failed: [] });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("re-downloads when Harvest's file_name or file_size changed", async () => {
    await seed(fixture.withReceipt);
    let size = BYTES.length;
    const { mock } = stubFetch(() => file(Buffer.alloc(size, "x")));
    await downloadReceipts();

    size = 2048;
    await exec(
      `UPDATE expenses SET receipt = jsonb_set(receipt, '{file_size}', '2048') WHERE id = ${EXPENSE_ID}`,
    );
    expect((await downloadReceipts()).downloaded).toBe(1);
    expect(
      await qOne("SELECT file_size FROM expense_receipts WHERE expense_id = @id", { id: EXPENSE_ID }),
    ).toEqual({ file_size: 2048 });

    await exec(
      `UPDATE expenses SET receipt = jsonb_set(receipt, '{file_name}', '"stock-v2.pdf"') WHERE id = ${EXPENSE_ID}`,
    );
    expect((await downloadReceipts()).downloaded).toBe(1);
    expect(
      await qOne("SELECT file_name FROM expense_receipts WHERE expense_id = @id", { id: EXPENSE_ID }),
    ).toEqual({ file_name: "stock-v2.pdf" });

    expect(mock).toHaveBeenCalledTimes(3);
  });

  it("retries with Harvest auth headers after a 403", async () => {
    await seed(fixture.withReceipt);
    const { calls } = stubFetch((url, authed) =>
      url === URL_A ? (authed ? file() : status(403)) : status(500),
    );

    const res = await downloadReceipts();

    expect(res.downloaded).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.headers.has("authorization")).toBe(false);
    expect(calls[1]!.headers.get("authorization")).toBe("Bearer tok_test_secret");
    expect(calls[1]!.headers.get("harvest-account-id")).toBe("1");
    expect(calls[1]!.headers.get("user-agent")).toBeTruthy();
  });

  it("treats an HTML page in place of a non-HTML receipt as needing auth", async () => {
    await seed(fixture.withReceipt);
    const login = () =>
      new Response("<html>Sign in</html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    const { calls } = stubFetch((url, authed) =>
      url === URL_A ? (authed ? file() : login()) : status(500),
    );

    const res = await downloadReceipts();

    expect(res.downloaded).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.headers.has("authorization")).toBe(true);
    const row = await qOne<{ content: Buffer }>(
      "SELECT content FROM expense_receipts WHERE expense_id = @id",
      { id: EXPENSE_ID },
    );
    expect(Buffer.compare(row!.content, Buffer.from(BYTES))).toBe(0);
  });

  it("re-fetches the expense for a fresh URL after auth also fails", async () => {
    await seed(fixture.withReceipt);
    const fresh = { ...fixture.withReceipt, receipt: { ...fixture.withReceipt.receipt, url: URL_B } };
    const { calls } = stubFetch((url) => {
      if (url === URL_A) return status(404);
      if (url === API_EXPENSE) return json(fresh);
      if (url === URL_B) return file();
      return status(500);
    });

    const res = await downloadReceipts();

    expect(res).toEqual({ downloaded: 1, skipped: 0, failed: [] });
    expect(calls.filter((c) => c.url === URL_A)).toHaveLength(2);
    expect(calls.filter((c) => c.url === API_EXPENSE)).toHaveLength(1);
    const row = await qOne<{ receipt: { url: string } }>(
      "SELECT receipt FROM expenses WHERE id = @id",
      { id: EXPENSE_ID },
    );
    expect(row!.receipt.url).toBe(URL_B);
    expect(
      await qOne("SELECT count(*)::int AS n FROM expense_receipts WHERE expense_id = @id", {
        id: EXPENSE_ID,
      }),
    ).toEqual({ n: 1 });
  });

  it("reports a receipt that cannot be fetched without throwing", async () => {
    await seed(fixture.withReceipt);
    stubFetch(() => status(404));

    const res = await downloadReceipts();

    expect(res.downloaded).toBe(0);
    expect(res.failed).toEqual([{ expenseId: EXPENSE_ID, error: expect.stringContaining("404") }]);
    expect(
      await qOne("SELECT count(*)::int AS n FROM expense_receipts"),
    ).toEqual({ n: 0 });
  });

  it("fails a receipt whose byte length differs from Harvest's file_size", async () => {
    await seed(fixture.withReceipt);
    const fresh = { ...fixture.withReceipt, receipt: { ...fixture.withReceipt.receipt, url: URL_B } };
    const short = Buffer.from("truncated");
    const { calls } = stubFetch((url) => (url === API_EXPENSE ? json(fresh) : file(short)));

    const res = await downloadReceipts();

    expect(res.downloaded).toBe(0);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0]!.error).toContain(`${BYTES.length}`);
    expect(res.failed[0]!.error).toContain(`${short.length}`);
    // The mismatch is a failed attempt: auth retry, then re-fetch + fresh URL.
    expect(calls.filter((c) => c.url === URL_A)).toHaveLength(2);
    expect(calls.filter((c) => c.url === API_EXPENSE)).toHaveLength(1);
    expect(calls.filter((c) => c.url === URL_B).length).toBeGreaterThan(0);
    expect(await qOne("SELECT count(*)::int AS n FROM expense_receipts")).toEqual({ n: 0 });
  });

  it("records an unexpected error for one receipt and still downloads the next", async () => {
    const other = {
      ...fixture.withReceipt,
      id: 1003,
      receipt: { ...fixture.withReceipt.receipt, url: `${URL_A}?id=1003` },
    };
    await seed(fixture.withReceipt, other);
    // Simulate storage blowing up for expense 1001 only.
    await exec(`
      CREATE FUNCTION fail_1001() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.expense_id = ${EXPENSE_ID} THEN RAISE EXCEPTION 'simulated storage failure'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_1001 BEFORE INSERT OR UPDATE ON expense_receipts
        FOR EACH ROW EXECUTE FUNCTION fail_1001();
    `);
    stubFetch(() => file());

    const res = await downloadReceipts();

    expect(res.downloaded).toBe(1);
    expect(res.failed).toEqual([
      { expenseId: EXPENSE_ID, error: expect.stringContaining("simulated storage failure") },
    ]);
    expect(
      await qOne("SELECT expense_id FROM expense_receipts"),
    ).toEqual({ expense_id: 1003 });
  });

  it("never sends Harvest credentials to a non-Harvest receipt host", async () => {
    const foreign = "https://receipts.example.com/1001.pdf";
    await seed({
      ...fixture.withReceipt,
      receipt: { ...fixture.withReceipt.receipt, url: foreign },
    });
    const { calls } = stubFetch((url) =>
      url === API_EXPENSE
        ? json({ ...fixture.withReceipt, receipt: { ...fixture.withReceipt.receipt, url: foreign } })
        : status(403),
    );

    const res = await downloadReceipts();

    expect(res.failed).toHaveLength(1);
    const foreignCalls = calls.filter((c) => c.url === foreign);
    expect(foreignCalls.length).toBeGreaterThan(0);
    for (const c of foreignCalls) expect(c.headers.has("authorization")).toBe(false);
  });
});

describe("downloadReceipts on a busy or slow receipt host", () => {
  /** Records the waits instead of sleeping, so these tests stay fast. */
  const sleeps = () => {
    const waits: number[] = [];
    return { waits, sleep: async (ms: number) => void waits.push(ms) };
  };
  const busy = (code: number, retryAfter?: string) =>
    new Response("busy", {
      status: code,
      headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
    });

  it("retries once after a 429, waiting as long as Retry-After asks", async () => {
    await seed(fixture.withReceipt);
    let n = 0;
    const { calls } = stubFetch(() => (n++ === 0 ? busy(429, "3") : file()));
    const { waits, sleep } = sleeps();

    const res = await downloadReceipts({ sleep });

    expect(res).toEqual({ downloaded: 1, skipped: 0, failed: [] });
    expect(waits).toEqual([3000]);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => !c.headers.has("authorization"))).toBe(true);
  });

  it("retries once after a 5xx, with a short default wait", async () => {
    await seed(fixture.withReceipt);
    let n = 0;
    stubFetch(() => (n++ === 0 ? busy(503) : file()));
    const { waits, sleep } = sleeps();

    const res = await downloadReceipts({ sleep });

    expect(res.downloaded).toBe(1);
    expect(waits).toEqual([1000]);
  });

  it("caps the wait at 30 seconds and understands an HTTP-date Retry-After", async () => {
    await seed(fixture.withReceipt, { ...fixture.withReceipt, id: 1003 });
    const inTenSeconds = new Date(Date.now() + 10_000).toUTCString();
    let n = 0;
    stubFetch(() => {
      n++;
      if (n === 1) return busy(429, "3600");
      if (n === 3) return busy(429, inTenSeconds);
      return file();
    });
    const { waits, sleep } = sleeps();

    const res = await downloadReceipts({ sleep });

    expect(res.downloaded).toBe(2);
    expect(waits[0]).toBe(30_000);
    expect(waits[1]).toBeGreaterThan(8_000);
    expect(waits[1]).toBeLessThanOrEqual(10_000);
  });

  it("gives up after one retry and reports the receipt as failed", async () => {
    await seed(fixture.withReceipt);
    const { calls } = stubFetch(() => busy(429, "1"));
    const { waits, sleep } = sleeps();

    const res = await downloadReceipts({ sleep });

    expect(res.downloaded).toBe(0);
    expect(res.failed).toEqual([{ expenseId: EXPENSE_ID, error: expect.stringContaining("429") }]);
    expect(calls).toHaveLength(2);
    expect(waits).toEqual([1000]);
  });

  it("times out a request that hangs and reports the receipt as failed", async () => {
    await seed(fixture.withReceipt);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: string | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) return; // no timeout: hang (the test then times out)
            signal.addEventListener("abort", () => reject(signal.reason));
          }),
      ),
    );

    const res = await downloadReceipts({ timeoutMs: 20, sleep: async () => {} });

    expect(res.downloaded).toBe(0);
    expect(res.failed).toEqual([
      { expenseId: EXPENSE_ID, error: expect.stringMatching(/time ?out|abort/i) },
    ]);
  }, 5_000);
});

describe("expense_receipts resource", () => {
  it("runs after expenses and records failures in sync_state", async () => {
    await seed(fixture.withReceipt);
    stubFetch(() => status(404));

    const res = await runResource({
      def: RESOURCES_BY_NAME.get("expense_receipts")!,
      mode: "full",
    });

    expect(res.itemsWritten).toBe(0);
    expect(res.receiptFailures).toEqual([
      { expenseId: EXPENSE_ID, error: expect.stringContaining("404") },
    ]);
    const state = await qOne<{ last_error: string | null }>(
      "SELECT last_error FROM sync_state WHERE resource = 'expense_receipts'",
    );
    expect(state!.last_error).toMatch(/\b1\b/);
  });

  it("clears last_error after a clean run", async () => {
    await seed(fixture.withReceipt);
    stubFetch(() => file());

    const res = await runResource({
      def: RESOURCES_BY_NAME.get("expense_receipts")!,
      mode: "full",
    });

    expect(res).toMatchObject({ itemsSeen: 1, itemsWritten: 1 });
    expect(res.receiptFailures ?? []).toEqual([]);
    const state = await qOne<{ last_error: string | null }>(
      "SELECT last_error FROM sync_state WHERE resource = 'expense_receipts'",
    );
    expect(state!.last_error).toBeNull();
  });
});

describe("fetch CLI --reset-resource expense_receipts", () => {
  it("refuses without --force and keeps stored receipts", async () => {
    await seed(fixture.withReceipt);
    stubFetch(() => file());
    await downloadReceipts();

    const run = spawnSync(
      process.execPath,
      // --dry-run: if the guard ever regresses, the dry run still writes nothing.
      ["--import", "tsx", "src/fetcher/cli.ts", "--reset-resource", "expense_receipts", "--dry-run"],
      { encoding: "utf8", env: process.env, timeout: 60_000 },
    );

    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/irrecoverable/i);
    expect(run.stderr).toContain("--force");
    expect(await qOne("SELECT count(*)::int AS n FROM expense_receipts")).toEqual({ n: 1 });
  });
});
