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
const BYTES = new TextEncoder().encode("%PDF-1.4 receipt bytes");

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

const file = () => new Response(BYTES, { status: 200 });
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
    const { mock } = stubFetch(() => file());
    await downloadReceipts();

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
