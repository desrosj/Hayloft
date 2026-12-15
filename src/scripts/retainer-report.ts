import { fileURLToPath } from "node:url";
import { closePool, q } from "../lib/db.js";

export type RetainerInvoiceRow = {
  id: number;
  number: string;
  retainer_id: number;
  client_id: number;
  amount: number;
  issue_date: string;
  state: string;
  raw_json: Record<string, unknown>;
};

export type RetainerSummary = {
  retainerId: number;
  clientId: number;
  invoices: { id: number; number: string; amount: number; issueDate: string; state: string }[];
  total: number;
  retainerKeys: string[];
};

/** Every key path (dot-joined, arrays flattened) whose own name contains "retainer". */
function retainerKeyPaths(value: unknown, prefix = "", out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const v of value) retainerKeyPaths(v, prefix, out);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (k.toLowerCase().includes("retainer")) out.add(path);
      retainerKeyPaths(v, path, out);
    }
  }
  return out;
}

export function summarizeRetainers(rows: RetainerInvoiceRow[]): RetainerSummary[] {
  const byRetainer = new Map<number, { rows: RetainerInvoiceRow[]; keys: Set<string> }>();
  for (const r of rows) {
    if (r.retainer_id == null) continue;
    const g = byRetainer.get(r.retainer_id) ?? { rows: [], keys: new Set<string>() };
    g.rows.push(r);
    retainerKeyPaths(r.raw_json, "", g.keys);
    byRetainer.set(r.retainer_id, g);
  }
  return [...byRetainer.entries()]
    .sort(([a], [b]) => a - b)
    .map(([retainerId, g]) => {
      const sorted = [...g.rows].sort(
        (a, b) => a.issue_date.localeCompare(b.issue_date) || a.id - b.id,
      );
      return {
        retainerId,
        clientId: sorted[0]!.client_id,
        invoices: sorted.map((r) => ({
          id: r.id,
          number: r.number,
          amount: r.amount,
          issueDate: r.issue_date,
          state: r.state,
        })),
        total: sorted.reduce((s, r) => s + r.amount, 0),
        retainerKeys: [...g.keys].sort(),
      };
    });
}

async function main() {
  const raw = await q<Omit<RetainerInvoiceRow, "amount" | "issue_date"> & { amount: string | null; issue_date: Date | string | null }>(
    `SELECT id, number, retainer_id, client_id, amount, issue_date, state, raw_json
       FROM invoices WHERE retainer_id IS NOT NULL ORDER BY retainer_id, issue_date, id`,
  );
  const summaries = summarizeRetainers(
    raw.map((r) => ({
      ...r,
      amount: Number(r.amount ?? 0),
      issue_date:
        r.issue_date instanceof Date
          ? r.issue_date.toISOString().slice(0, 10)
          : (r.issue_date ?? ""),
    })),
  );
  if (summaries.length === 0) {
    console.log("No invoices with a retainer_id found.");
    return;
  }
  const keys = new Set<string>();
  for (const s of summaries) {
    console.log(`\nRetainer ${s.retainerId} (client ${s.clientId}) - ${s.invoices.length} invoice(s), total ${s.total.toFixed(2)}`);
    console.table(s.invoices);
    s.retainerKeys.forEach((k) => keys.add(k));
  }
  console.log("\nDistinct retainer-related keys in invoice raw_json:");
  for (const k of [...keys].sort()) console.log(`  ${k}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await main();
  } finally {
    await closePool();
  }
  process.exit(0);
}
