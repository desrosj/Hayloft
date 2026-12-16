import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { closePool, qOne, qScalar } from "../../src/lib/db.js";
import { RESOURCES_BY_NAME, fetchOrder } from "../../src/fetcher/resources.js";
import { runResource } from "../../src/fetcher/runner.js";
import { upsertBatch } from "../../src/fetcher/upsert.js";
import { resetDb } from "../helpers/db.js";
import fixture from "../fixtures/harvest-expense.json" with { type: "json" };

afterAll(async () => {
  await closePool();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("expenses resource", () => {
  it("stores an expense with its foreign keys and receipt metadata", async () => {
    await resetDb();
    await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [fixture.withReceipt]);
    const row = await qOne<Record<string, unknown>>("SELECT * FROM expenses WHERE id = @id", {
      id: fixture.withReceipt.id,
    });
    expect(row).toMatchObject({
      client_id: 3,
      project_id: 7,
      user_id: 5,
      user_assignment_id: 21,
      expense_category_id: 11,
      invoice_id: 42,
      total_cost: 49,
      is_billed: true,
    });
    expect(row!.receipt).toEqual({
      url: expect.any(String),
      file_name: "stock.pdf",
      file_size: 1234,
      content_type: "application/pdf",
    });
  });

  it("stores an expense without a receipt (receipt IS NULL)", async () => {
    await resetDb();
    await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [fixture.withoutReceipt]);
    const row = await qOne<Record<string, unknown>>("SELECT * FROM expenses WHERE id = @id", {
      id: fixture.withoutReceipt.id,
    });
    expect(row!.receipt).toBeNull();
    expect(row!.invoice_id).toBeNull();
    expect(row!.expense_category_id).toBe(12);
  });

  it("stores expense categories", async () => {
    await resetDb();
    await upsertBatch(RESOURCES_BY_NAME.get("expense_categories")!, [
      {
        id: 12,
        name: "Mileage",
        unit_name: "mile",
        unit_price: 0.5,
        is_active: true,
        created_at: "2024-01-01T00:00:00Z",
        updated_at: "2024-01-02T00:00:00Z",
      },
    ]);
    expect(
      await qOne("SELECT name, unit_name, unit_price, is_active FROM expense_categories WHERE id = 12"),
    ).toMatchObject({ name: "Mileage", unit_name: "mile", unit_price: 0.5, is_active: true });
  });

  it("fetchOrder puts expense_categories and projects before expenses", () => {
    const names = fetchOrder().map((r) => r.name);
    const e = names.indexOf("expenses");
    expect(e).toBeGreaterThan(-1);
    expect(names.indexOf("expense_categories")).toBeLessThan(e);
    expect(names.indexOf("projects")).toBeLessThan(e);
    expect(names.indexOf("users")).toBeLessThan(e);
  });

  it("runResource pages through /expenses", async () => {
    await resetDb();
    const page = (expenses: unknown[], n: number, next: number | null) =>
      new Response(
        JSON.stringify({
          expenses,
          per_page: 100,
          total_pages: 2,
          total_entries: 3,
          next_page: next,
          previous_page: n > 1 ? n - 1 : null,
          page: n,
          links: {},
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const third = { ...fixture.withoutReceipt, id: 1003 };
    const fetchMock = vi.fn(async (url: string) => {
      const u = new URL(url);
      expect(u.pathname).toBe("/v2/expenses");
      return u.searchParams.get("page") === "1"
        ? page([fixture.withReceipt, fixture.withoutReceipt], 1, 2)
        : page([third], 2, null);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await runResource({ def: RESOURCES_BY_NAME.get("expenses")!, mode: "full" });
    expect(res.itemsSeen).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await qScalar<number>("SELECT count(*) FROM expenses")).toBe(3);
  });
});
