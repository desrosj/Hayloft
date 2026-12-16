import { HarvestError, harvestFetch, paginate, rateSnapshot } from "../lib/harvest.js";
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

/** `notes`: undefined keeps the stored notes, null clears them. */
async function setLastSync(
  resource: string,
  fullSync: boolean,
  total: number,
  error?: string,
  notes?: string | null,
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
      notes = CASE WHEN @keepNotes THEN sync_state.notes ELSE EXCLUDED.notes END
    `,
    {
      resource,
      now,
      full: fullSync ? now : null,
      total,
      err: error ?? null,
      notes: notes ?? null,
      keepNotes: notes === undefined,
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
  /** Worth showing in the fetch summary, e.g. parents skipped as deleted in Harvest. */
  notes?: string;
}

export async function runResource(opts: RunResourceOpts): Promise<RunResourceResult> {
  const { def, mode, limit, maxPages, startPage, since, onProgress } = opts;

  if (def.name === "user_teammates") return recordingErrors(def, () => runUserTeammates(opts));
  if (Object.hasOwn(PER_PARENT_CHILDREN, def.name)) {
    return recordingErrors(def, () => runPerParentChildren(opts, def.name as PerParentChild));
  }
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

/** Children Harvest lists per parent, fetched for every parent in the archive. */
const PER_PARENT_CHILDREN = {
  invoice_payments: { parents: "invoices", parentKey: "invoice_id", segment: "payments" },
  invoice_messages: { parents: "invoices", parentKey: "invoice_id", segment: "messages" },
  estimate_messages: { parents: "estimates", parentKey: "estimate_id", segment: "messages" },
} as const;
type PerParentChild = keyof typeof PER_PARENT_CHILDREN;

/**
 * Whether `err`, from the first page of a parent's children, means that the
 * parent was deleted in Harvest: a 404, confirmed by the parent itself
 * answering 404. Any other error, or a parent that still exists, is not a
 * deletion: it fails the resource rather than skip children Harvest still has.
 */
async function parentDeleted(parentPath: string, err: unknown): Promise<boolean> {
  if (!(err instanceof HarvestError) || err.status !== 404) return false;
  try {
    await harvestFetch(parentPath);
    return false;
  } catch (parentErr) {
    if (parentErr instanceof HarvestError && parentErr.status === 404) return true;
    throw parentErr;
  }
}

async function runPerParentChildren(
  opts: RunResourceOpts,
  childTable: PerParentChild,
): Promise<RunResourceResult> {
  const { onProgress } = opts;
  const { parents, parentKey, segment } = PER_PARENT_CHILDREN[childTable];
  const def = RESOURCES_BY_NAME.get(childTable)!;
  // Identifiers come from PER_PARENT_CHILDREN only.
  const parentRows = await q<{ id: number }>(`SELECT id FROM ${parents} ORDER BY id`);
  const deleted: number[] = [];
  let seen = 0;
  let written = 0;
  let i = 0;
  for (const parent of parentRows) {
    i++;
    const parentPath = `/${parents}/${parent.id}`;
    const current: Record<string, unknown>[] = [];
    let complete = true;
    let pages = 0;
    try {
      for await (const { page } of paginate<Record<string, unknown>>(
        `${parentPath}/${segment}`,
      )) {
        pages++;
        const items = (page as unknown as Record<string, unknown>)[childTable] as Record<
          string,
          unknown
        >[];
        if (!Array.isArray(items)) {
          complete = false;
          continue;
        }
        const rows = items.map((it) => ({ ...it, [parentKey]: parent.id }));
        const w = await upsertBatch(def, rows);
        current.push(...items);
        seen += rows.length;
        written += w;
      }
    } catch (err) {
      // Only before any page arrived: a 404 later on is not a clean deletion.
      if (pages > 0 || !(await parentDeleted(parentPath, err))) throw err;
      // Deleted in Harvest: keep what the archive holds for it, and say so.
      deleted.push(parent.id);
      complete = false;
    }
    // Every page arrived: children Harvest no longer lists were removed there.
    if (complete) await pruneChildren(childTable, parentKey, parent.id, current);
    onProgress?.({
      page: i,
      totalPages: parentRows.length,
      itemsSeen: seen,
      itemsWritten: written,
      totalEntries: parentRows.length,
    });
  }
  const one = parents.slice(0, -1);
  const notes =
    deleted.length > 0
      ? `Skipped ${deleted.length} ${deleted.length === 1 ? one : parents} deleted in Harvest: ${deleted.join(", ")}`
      : undefined;
  await setLastSync(childTable, true, written, undefined, notes ?? null);
  return { itemsSeen: seen, itemsWritten: written, notes };
}

export { rateSnapshot };
