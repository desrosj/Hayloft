import { describe, expect, it } from "vitest";
import { summarizeRetainers } from "../../src/scripts/retainer-report.js";

const row = (id: number, retainer_id: number | null, amount: number, issue_date: string, raw: Record<string, unknown> = {}) => ({
  id,
  number: `INV-${id}`,
  retainer_id: retainer_id as number,
  client_id: retainer_id === 9 ? 2 : 1,
  amount,
  issue_date,
  state: "paid",
  raw_json: { id, retainer_id, ...raw },
});

describe("summarizeRetainers", () => {
  it("groups invoices by retainer, ordered by date, ignoring null retainers", () => {
    const out = summarizeRetainers([
      row(3, 5, 200, "2024-03-01"),
      row(1, 5, 100.5, "2024-01-01"),
      row(4, 9, 50, "2024-02-01", { retainer: { name: "x", retainer_balance: 1 } }),
      row(2, null, 999, "2024-01-15"),
    ]);
    expect(out.map((s) => s.retainerId)).toEqual([5, 9]);
    expect(out[0]!.invoices.map((i) => i.id)).toEqual([1, 3]);
    expect(out[0]!.total).toBe(300.5);
    expect(out[0]!.clientId).toBe(1);
    expect(out[0]!.retainerKeys).toContain("retainer_id");
    expect(out[1]!.retainerKeys).toEqual(["retainer", "retainer.retainer_balance", "retainer_id"]);
  });

  it("rounds the total to cents", () => {
    const out = summarizeRetainers([row(1, 5, 0.1, "2024-01-01"), row(2, 5, 0.2, "2024-01-02")]);
    expect(out[0]!.total).toBe(0.3);
  });

  it("returns nothing when there are no retainer invoices", () => {
    expect(summarizeRetainers([row(1, null, 10, "2024-01-01")])).toEqual([]);
  });
});
