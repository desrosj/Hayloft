import { harvestFetch, paginate, rateSnapshot } from "../lib/harvest.js";
import { getPool, q, qOne } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import type { FetchMode, ResourceDef } from "./types.js";
import { RESOURCES_BY_NAME } from "./resources.js";
import { pruneChildren, upsertBatch } from "./upsert.js";
import { downloadReceipts, type ReceiptResult } from "./receipts.js";

interface RunResourceOpts {
  def: ResourceDef;
  mode: FetchMode;
  limit?: number;
  maxPages?: number;
  startPage?: number;
  since?: string;
  onProgress?: (info: {
    page: number;
    totalPages: number;
    itemsSeen: number;
    itemsWritten: number;
    totalEntries: number;
  }) => void;
}

async function getLastSync(resource: string): Promise<string | undefined> {
  const row = await qOne<{ last_synced_at: string | null }>(
    "SELECT last_synced_at FROM sync_state WHERE resource = @resource",
    { resource },
  );
  return row?.last_synced_at ?? undefined;
}

async function setLastSync(
  resource: string,
  fullSync: boolean,
  total: number,
  error?: string,
  notes?: string,
) {
  const now = new Date().toISOString();
  await q(
    `
    INSERT INTO sync_state (resource, last_synced_at, last_full_sync_at, total_records, last_error, notes)
    VALUES (@resource, @now, @full, @total, @err, @notes)
    ON CONFLICT(resource) DO UPDATE SET
      last_synced_at = EXCLUDED.last_synced_at,
      last_full_sync_at = COALESCE(EXCLUDED.last_full_sync_at, sync_state.last_full_sync_at),
      total_records = EXCLUDED.total_records,
      last_error = EXCLUDED.last_error,
      notes = COALESCE(EXCLUDED.notes, sync_state.notes)
    `,
    {
      resource,
      now,
      full: fullSync ? now : null,
      total,
      err: error ?? null,
      notes: notes ?? null,
    },
  );
}

/**
 * Records a failed fetch in sync_state.last_error (keeping the rest of the
 * row), so the export can tell the resource is incomplete; then rethrows.
 */
async function recordingErrors<T>(def: ResourceDef, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    await q(
      `INSERT INTO sync_state (resource, last_error) VALUES (@resource, @err)
       ON CONFLICT (resource) DO UPDATE SET last_error = EXCLUDED.last_error`,
      { resource: def.name, err: (err as Error).message ?? String(err) },
    );
    throw err;
  }
}

export interface RunResourceResult {
  itemsSeen: number;
  itemsWritten: number;
  /** expense_receipts only: receipts that could not be downloaded. */
  receiptFailures?: ReceiptResult["failed"];
}

export async function runResource(opts: RunResourceOpts): Promise<RunResourceResult> {
  const { def, mode, limit, maxPages, startPage, since, onProgress } = opts;

  if (def.name === "user_teammates") return recordingErrors(def, () => runUserTeammates(opts));
  if (def.name === "invoice_payments")
    return recordingErrors(def, () => runInvoiceChildren(opts, "invoice_payments"));
  if (def.name === "invoice_messages")
    return recordingErrors(def, () => runInvoiceChildren(opts, "invoice_messages"));
  if (def.name === "estimate_messages") return recordingErrors(def, () => runEstimateChildren(opts));
  if (def.name === "company") return recordingErrors(def, () => runSingleton(opts));
  if (def.name === "expense_receipts") return runReceipts(opts);

  const query: Record<string, string | number> = {};
  if (def.supportsUpdatedSince) {
    const updatedSince = since ?? (mode === "sync" ? await getLastSync(def.name) : undefined);
    if (updatedSince) query.updated_since = updatedSince;
  }

  let itemsSeen = 0;
  let itemsWritten = 0;
  let pageCount = 0;

  try {
    for await (const { page, pageNum } of paginate<Record<string, unknown>>(def.path, {
      isReportsApi: def.isReportsApi,
      query,
      startPage,
    })) {
      pageCount++;
      const items = (page as unknown as Record<string, unknown>)[def.envelopeKey] as Record<
        string,
        unknown
      >[];
      if (!Array.isArray(items)) {
        logger.error({ resource: def.name, page: pageNum }, "missing envelope key");
        break;
      }

      let toWrite = items;
      if (limit !== undefined && itemsSeen + items.length > limit) {
        toWrite = items.slice(0, limit - itemsSeen);
      }

      const written = await upsertBatch(def, toWrite);
      itemsSeen += toWrite.length;
      itemsWritten += written;

      onProgress?.({
        page: pageNum,
        totalPages: page.total_pages,
        itemsSeen,
        itemsWritten,
        totalEntries: page.total_entries,
      });

      if (limit !== undefined && itemsSeen >= limit) break;
      if (maxPages !== undefined && pageCount >= maxPages) break;
    }

    await setLastSync(def.name, mode === "full" && !limit && !maxPages, itemsWritten);
  } catch (err) {
    await setLastSync(def.name, false, itemsWritten, (err as Error).message);
    throw err;
  }

  return { itemsSeen, itemsWritten };
}

async function runSingleton(opts: RunResourceOpts) {
  const { def, onProgress } = opts;
  const data = await harvestFetch<Record<string, unknown>>(def.path);
  // Harvest's /company endpoint returns a singleton with no `id` field.
  // SQLite's INTEGER PRIMARY KEY auto-aliased to ROWID, but Postgres won't.
  // Synthesize a stable id so the row can be upserted.
  if (data.id === undefined || data.id === null) data.id = 1;
  const written = await upsertBatch(def, [data]);
  onProgress?.({
    page: 1,
    totalPages: 1,
    itemsSeen: 1,
    itemsWritten: written,
    totalEntries: 1,
  });
  await setLastSync(def.name, true, written);
  return { itemsSeen: 1, itemsWritten: written };
}

async function runReceipts(opts: RunResourceOpts): Promise<RunResourceResult> {
  const { onProgress } = opts;
  let res: ReceiptResult;
  try {
    res = await downloadReceipts({
      onProgress: (done, total) =>
        onProgress?.({
          page: done,
          totalPages: total,
          itemsSeen: done,
          itemsWritten: done,
          totalEntries: total,
        }),
    });
  } catch (err) {
    await setLastSync("expense_receipts", false, 0, (err as Error).message);
    throw err;
  }
  const failures = res.failed.length;
  await setLastSync(
    "expense_receipts",
    true,
    res.downloaded,
    failures > 0 ? `${failures} receipt(s) failed to download` : undefined,
  );
  return {
    itemsSeen: res.downloaded + res.skipped + failures,
    itemsWritten: res.downloaded,
    receiptFailures: res.failed,
  };
}

async function runUserTeammates(opts: RunResourceOpts) {
  const { onProgress } = opts;
  const users = await q<{ id: number }>(
    "SELECT id FROM users WHERE is_active = true",
  );
  let seen = 0;
  let written = 0;
  let skippedUsers = 0;
  let i = 0;
  const pool = getPool();
  for (const u of users) {
    i++;
    let data: { teammates: { id: number }[] };
    try {
      data = await harvestFetch<{ teammates: { id: number }[] }>(
        `/users/${u.id}/teammates`,
      );
    } catch (err) {
      const msg = (err as Error).message ?? "";
      if (/\b(40[34]|422)\b/.test(msg)) {
        skippedUsers++;
        continue;
      }
      throw err;
    }
    await pool.query("DELETE FROM user_teammates WHERE user_id = $1", [u.id]);
    for (const t of data.teammates ?? []) {
      await pool.query(
        "INSERT INTO user_teammates (user_id, teammate_id, raw_json) VALUES ($1, $2, $3) ON CONFLICT (user_id, teammate_id) DO UPDATE SET raw_json = EXCLUDED.raw_json",
        [u.id, t.id, JSON.stringify(t)],
      );
      written++;
      seen++;
    }
    onProgress?.({
      page: i,
      totalPages: users.length,
      itemsSeen: seen,
      itemsWritten: written,
      totalEntries: users.length,
    });
  }
  await setLastSync(
    "user_teammates",
    true,
    written,
    undefined,
    skippedUsers > 0 ? `Skipped ${skippedUsers} non-manager users` : undefined,
  );
  return { itemsSeen: seen, itemsWritten: written };
}

async function runInvoiceChildren(
  opts: RunResourceOpts,
  childTable: "invoice_payments" | "invoice_messages",
) {
  const { onProgress } = opts;
  const envelopeKey = childTable;
  const invoices = await q<{ id: number }>("SELECT id FROM invoices");
  let seen = 0;
  let written = 0;
  let i = 0;
  for (const inv of invoices) {
    i++;
    const path = `/invoices/${inv.id}/${childTable === "invoice_payments" ? "payments" : "messages"}`;
    const current: Record<string, unknown>[] = [];
    let complete = true;
    for await (const { page } of paginate<Record<string, unknown>>(path)) {
      const items = (page as unknown as Record<string, unknown>)[envelopeKey] as Record<
        string,
        unknown
      >[];
      if (!Array.isArray(items)) {
        complete = false;
        continue;
      }
      const rows = items.map((it) => ({ ...it, invoice_id: inv.id }));
      const def = RESOURCES_BY_NAME.get(childTable)!;
      const w = await upsertBatch({ ...def, table: childTable }, rows);
      current.push(...items);
      seen += rows.length;
      written += w;
    }
    // Every page arrived: children Harvest no longer lists were removed there.
    if (complete) await pruneChildren(childTable, "invoice_id", inv.id, current);
    onProgress?.({
      page: i,
      totalPages: invoices.length,
      itemsSeen: seen,
      itemsWritten: written,
      totalEntries: invoices.length,
    });
  }
  await setLastSync(childTable, true, written);
  return { itemsSeen: seen, itemsWritten: written };
}

async function runEstimateChildren(opts: RunResourceOpts) {
  const { onProgress } = opts;
  const estimates = await q<{ id: number }>("SELECT id FROM estimates");
  let seen = 0;
  let written = 0;
  let i = 0;
  for (const est of estimates) {
    i++;
    const current: Record<string, unknown>[] = [];
    let complete = true;
    for await (const { page } of paginate<Record<string, unknown>>(
      `/estimates/${est.id}/messages`,
    )) {
      const items = (page as unknown as Record<string, unknown>).estimate_messages as Record<
        string,
        unknown
      >[];
      if (!Array.isArray(items)) {
        complete = false;
        continue;
      }
      const rows = items.map((it) => ({ ...it, estimate_id: est.id }));
      const def = RESOURCES_BY_NAME.get("estimate_messages")!;
      const w = await upsertBatch({ ...def, table: "estimate_messages" }, rows);
      current.push(...items);
      seen += rows.length;
      written += w;
    }
    // Every page arrived: messages Harvest no longer lists were removed there.
    if (complete) await pruneChildren("estimate_messages", "estimate_id", est.id, current);
    onProgress?.({
      page: i,
      totalPages: estimates.length,
      itemsSeen: seen,
      itemsWritten: written,
      totalEntries: estimates.length,
    });
  }
  await setLastSync("estimate_messages", true, written);
  return { itemsSeen: seen, itemsWritten: written };
}

export { rateSnapshot };
