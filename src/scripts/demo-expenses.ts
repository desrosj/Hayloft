/**
 * Demo expenses for seed-demo: 5 categories, 20 expenses, 3 of them with
 * receipt metadata but only 2 with a stored file, so `npm run export`
 * demonstrates its missing-receipt warning.
 */
import { createHash } from "node:crypto";
import { q } from "../lib/db.js";

type Upsert = (table: string, row: Record<string, unknown>) => Promise<void>;

export const DEMO_CATEGORIES = [
  { id: 801, name: "Software & Licences", unit_name: null, unit_price: null },
  { id: 802, name: "Travel", unit_name: null, unit_price: null },
  { id: 803, name: "Mileage", unit_name: "mile", unit_price: 0.67 },
  { id: 804, name: "Meals", unit_name: null, unit_price: null },
  { id: 805, name: "Hosting", unit_name: null, unit_price: null },
];

const NOTES: Record<number, string[]> = {
  801: ["Stock photo licence", "Font licence", "Plugin licence"],
  802: ["Train to client workshop", "Flight to onsite kickoff"],
  803: ["Drive to client office", "Mileage to user testing"],
  804: ["Team lunch with client", "Working dinner"],
  805: ["Staging server", "CDN overage"],
};

/** A tiny, valid-looking one-page PDF, deterministic per expense. */
export function demoPdf(expenseId: number): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n` +
      `2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n` +
      `3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>endobj\n` +
      `% Demo receipt for expense ${expenseId}\ntrailer<</Root 1 0 R>>\n%%EOF\n`,
    "latin1",
  );
}

const RECEIPT_COUNT = 20;
/** Indexes (into the 20 demo expenses) that carry receipt metadata. */
const WITH_RECEIPT = [0, 5, 11];
/** Of those, the one whose file is deliberately never stored. */
const MISSING_FILE = 11;

export async function seedDemoExpenses(opts: {
  upsert: Upsert;
  rand: () => number;
  userIds: number[];
  projects: { id: number; client_id: number }[];
  invoices: { id: number; client_id: number }[];
  daysAgo: (n: number) => Date;
}): Promise<{ expenses: number; receiptsStored: number }> {
  const { upsert, rand, userIds, projects, invoices, daysAgo } = opts;
  const iso = (d: Date) => d.toISOString();
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const pick = <T>(a: T[]): T => a[Math.floor(rand() * a.length)]!;

  for (const c of DEMO_CATEGORIES) {
    await upsert("expense_categories", {
      ...c,
      is_active: true,
      created_at: iso(daysAgo(900)),
      updated_at: iso(daysAgo(900)),
      raw_json: "{}",
    });
  }

  let stored = 0;
  for (let i = 0; i < RECEIPT_COUNT; i++) {
    const id = 80_000 + i;
    const cat = DEMO_CATEGORIES[i % DEMO_CATEGORIES.length]!;
    const project = pick(projects);
    const spent = daysAgo(20 + i * 24);
    const units = cat.unit_price ? 10 + Math.floor(rand() * 90) : 1;
    const total = cat.unit_price
      ? Math.round(units * cat.unit_price * 100) / 100
      : Math.round((15 + rand() * 485) * 100) / 100;
    // Every third expense is on an invoice for the same client, when one exists.
    const invoice = i % 3 === 0 ? invoices.find((v) => v.client_id === project.client_id) : undefined;

    let receipt: Record<string, unknown> | null = null;
    if (WITH_RECEIPT.includes(i)) {
      const bytes = demoPdf(id);
      receipt = {
        url: `https://acmedigital.harvestapp.com/expenses/${id}/receipt`,
        file_name: `receipt-${id}.pdf`,
        file_size: bytes.length,
        content_type: "application/pdf",
      };
    }

    await upsert("expenses", {
      id,
      spent_date: day(spent),
      user_id: pick(userIds),
      client_id: project.client_id,
      project_id: project.id,
      expense_category_id: cat.id,
      user_assignment_id: null,
      invoice_id: invoice?.id ?? null,
      notes: pick(NOTES[cat.id]!),
      units,
      total_cost: total,
      billable: true,
      is_billed: !!invoice,
      is_closed: !!invoice,
      is_locked: !!invoice,
      locked_reason: invoice ? "Expense is invoiced." : null,
      receipt: receipt ? JSON.stringify(receipt) : null,
      created_at: iso(spent),
      updated_at: iso(spent),
      raw_json: "{}",
    });

    if (receipt && i !== MISSING_FILE) {
      const bytes = demoPdf(id);
      await q(
        `INSERT INTO expense_receipts
           (expense_id, file_name, content_type, file_size, sha256, content, downloaded_at)
         VALUES (@id, @name, 'application/pdf', @size, @sha, @content, now())
         ON CONFLICT (expense_id) DO UPDATE SET
           file_name = EXCLUDED.file_name, content_type = EXCLUDED.content_type,
           file_size = EXCLUDED.file_size, sha256 = EXCLUDED.sha256,
           content = EXCLUDED.content, downloaded_at = EXCLUDED.downloaded_at`,
        {
          id,
          name: receipt.file_name,
          size: bytes.length,
          sha: createHash("sha256").update(bytes).digest("hex"),
          content: bytes,
        },
      );
      stored++;
    }
  }
  return { expenses: RECEIPT_COUNT, receiptsStored: stored };
}
