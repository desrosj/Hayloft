import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, readFileSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import type pg from "pg";
import yazl from "yazl";
import { HAS_RECEIPT, RECEIPTS_TO_DOWNLOAD_SQL } from "../fetcher/receipts.js";
import { RESOURCES_BY_NAME } from "../fetcher/resources.js";
import { named, q, withTx } from "../lib/db.js";
import { EXPORT_TABLES, exportResources } from "./tables.js";

/**
 * The migration export: one zip holding every exported table as JSON Lines
 * (each line is the raw Harvest API object), the receipt files, and a
 * manifest. The format is documented in docs/export-format.md.
 */

export type Manifest = {
  format: "hayloft-export";
  format_version: 1;
  exported_at: string;
  hayloft_version: string;
  tables: Record<string, number>;
  receipts: {
    expense_id: number;
    path: string;
    file_name: string;
    content_type: string | null;
    sha256: string;
    size: number;
  }[];
  missing_receipts: number[];
};

const BATCH_SIZE = 1000;
/** JSONL is handed to the zip in chunks of roughly this many characters. */
const CHUNK_CHARS = 64 * 1024;

const TABLES_BY_NAME = new Map(EXPORT_TABLES.map((t) => [t.table, t]));

async function rows<T>(
  db: pg.PoolClient | undefined,
  sql: string,
  params: Record<string, unknown> = {},
): Promise<T[]> {
  if (!db) return q<T>(sql, params);
  const { text, values } = named(sql, params);
  return (await db.query(text, values)).rows as T[];
}

/**
 * Yields each row's `raw_json` (the Harvest API object) in id order, reading
 * `BATCH_SIZE` rows at a time with keyset pagination. Child rows get their
 * parent's id under `parentKey` when the raw object lacks it. A row without
 * a raw_json object fails the export: a partial record is never written.
 *
 * Pass `db` to read inside a transaction (writeBundle uses one snapshot).
 */
export async function* exportRows(
  table: string,
  parentKey?: string,
  db?: pg.PoolClient,
): AsyncGenerator<Record<string, unknown>> {
  const def = TABLES_BY_NAME.get(table);
  if (!def) throw new Error(`Not an exported table: ${table}`);
  if (parentKey !== undefined && parentKey !== def.parentKey) {
    throw new Error(`Table ${table} has no parent key ${parentKey}`);
  }
  const key = parentKey ?? def.parentKey;
  // Identifiers come from EXPORT_TABLES only, never from the caller.
  const cols = key ? `id, raw_json, ${key} AS parent_id` : "id, raw_json";

  let after: number | null = null;
  for (;;) {
    const batch: { id: number; raw_json: unknown; parent_id?: number | null }[] =
      after === null
        ? await rows(db, `SELECT ${cols} FROM ${def.table} ORDER BY id LIMIT ${BATCH_SIZE}`)
        : await rows(
            db,
            `SELECT ${cols} FROM ${def.table} WHERE id > @after ORDER BY id LIMIT ${BATCH_SIZE}`,
            { after },
          );

    for (const row of batch) {
      const raw = row.raw_json;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(
          `${table} row id=${row.id} has no raw_json object; refusing to export a partial record`,
        );
      }
      const obj = raw as Record<string, unknown>;
      if (key && obj[key] == null && row.parent_id != null) obj[key] = row.parent_id;
      yield obj;
    }

    if (batch.length < BATCH_SIZE) return;
    after = batch[batch.length - 1]!.id;
  }
}

/**
 * Zip path for a receipt: `receipts/<expenseId>/<safe name>`. The safe name
 * is the file name's last path segment (split on `/` and `\`), with control
 * characters replaced by `_` and leading dots stripped; `receipt` if nothing
 * is left. The expense id directory keeps paths unique.
 */
export function receiptPath(expenseId: number, fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? "";
  const safe = base.replace(/[\u0000-\u001f\u007f-\u009f]/g, "_").replace(/^\.+/, "");
  return `receipts/${expenseId}/${safe || "receipt"}`;
}

function hayloftVersion(): string {
  const pkg = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { version?: unknown };
  if (typeof pkg.version !== "string") throw new Error("package.json has no version");
  return pkg.version;
}

/**
 * Ids of expenses whose receipt is not (or no longer correctly) downloaded:
 * the receipt downloader's work list. Pass `db` to read inside a transaction.
 */
export async function missingReceipts(db?: pg.PoolClient): Promise<number[]> {
  return (await rows<{ id: number }>(db, RECEIPTS_TO_DOWNLOAD_SQL)).map((m) => m.id);
}

/** What sync_state says about the last fetch of one exported resource. */
export type FetchStatus = {
  resource: string;
  /** false when the resource has no sync_state row: never fetched. */
  recorded: boolean;
  last_synced_at: Date | null;
  last_full_sync_at: Date | null;
  last_error: string | null;
};

/**
 * The fetch status of every exported resource (see exportResources), in
 * export order. Pass `db` to read inside a transaction.
 */
export async function fetchStatus(db?: pg.PoolClient): Promise<FetchStatus[]> {
  const names = exportResources();
  const found = await rows<Omit<FetchStatus, "recorded">>(
    db,
    `SELECT resource, last_synced_at, last_full_sync_at, last_error FROM sync_state
      WHERE resource = ANY(@names::text[])`,
    { names },
  );
  const byName = new Map(found.map((r) => [r.resource, r]));
  return names.map((resource) => {
    const r = byName.get(resource);
    return r
      ? { ...r, recorded: true }
      : {
          resource,
          recorded: false,
          last_synced_at: null,
          last_full_sync_at: null,
          last_error: null,
        };
  });
}

/**
 * Resources whose data may be incomplete: never fetched, never fully fetched
 * (only limited or partial runs), or whose last fetch failed or was skipped.
 *
 * A resource fetched per parent row (`perParent`, e.g. invoice payments per
 * invoice) is also incomplete when a parent is, or when a parent was fetched
 * again after the resource's last full fetch: it then ran over a parent list
 * that may have lacked rows. Results are in the order of `status`.
 */
export function incompleteFetches(status: FetchStatus[]): { resource: string; reason: string }[] {
  const byName = new Map(status.map((s) => [s.resource, s]));
  const reasons = new Map<string, string | null>();

  function reasonFor(s: FetchStatus): string | null {
    if (reasons.has(s.resource)) return reasons.get(s.resource) ?? null;
    let reason = !s.recorded
      ? "never fetched"
      : s.last_error
        ? `last fetch failed: ${s.last_error}`
        : !s.last_full_sync_at
          ? "never fully fetched"
          : null;
    const def = RESOURCES_BY_NAME.get(s.resource);
    if (!reason && def?.perParent) {
      for (const parentName of def.dependsOn ?? []) {
        const parent = byName.get(parentName);
        if (!parent) {
          throw new Error(`${s.resource} is fetched per ${parentName}, whose fetch is not checked`);
        }
        if (reasonFor(parent)) {
          reason = `fetched per ${parentName}, which is not completely fetched`;
          break;
        }
        const parentFetched = Math.max(
          parent.last_synced_at?.getTime() ?? 0,
          parent.last_full_sync_at?.getTime() ?? 0,
        );
        if (s.last_full_sync_at!.getTime() < parentFetched) {
          reason = `fetched before the latest fetch of ${parentName} (${new Date(parentFetched).toISOString()})`;
          break;
        }
      }
    }
    reasons.set(s.resource, reason);
    return reason;
  }

  const out: { resource: string; reason: string }[] = [];
  for (const s of status) {
    const reason = reasonFor(s);
    if (reason) out.push({ resource: s.resource, reason });
  }
  return out;
}

/** JSONL text for one table, in chunks of about CHUNK_CHARS. */
async function* jsonl(
  table: string,
  parentKey: string | undefined,
  db: pg.PoolClient,
  onRow: () => void,
): AsyncGenerator<string> {
  let buf = "";
  for await (const row of exportRows(table, parentKey, db)) {
    buf += JSON.stringify(row) + "\n";
    onRow();
    if (buf.length >= CHUNK_CHARS) {
      yield buf;
      buf = "";
    }
  }
  if (buf) yield buf;
}

async function writeZip(path: string, db: pg.PoolClient): Promise<Manifest> {
  const exportedAt = new Date().toISOString();
  const zip = new yazl.ZipFile();
  const file = createWriteStream(path);

  // Rejects as soon as the zip or the file stream fails, so no wait below can hang.
  let fail!: (err: unknown) => void;
  const failed = new Promise<never>((_, reject) => (fail = reject));
  failed.catch(() => {});
  zip.on("error", fail);
  const written = pipeline(zip.outputStream, file);
  written.catch(fail);

  // yazl writes entries in the order added; each entry's stream is fed only
  // as fast as the zip drains it, so memory stays bounded.
  async function addEntry(
    name: string,
    source: AsyncIterable<string | Buffer> | Iterable<Buffer>,
    options?: { compress: boolean },
  ) {
    const entry = new PassThrough();
    zip.addReadStream(entry, name, options);
    for await (const chunk of source) {
      if (!entry.write(chunk)) await Promise.race([once(entry, "drain"), failed]);
    }
    entry.end();
  }

  try {
    const tables: Record<string, number> = {};
    for (const { table, parentKey } of EXPORT_TABLES) {
      let count = 0;
      await addEntry(`data/${table}.jsonl`, jsonl(table, parentKey, db, () => count++));
      tables[table] = count;
    }

    // Missing = the downloader's work list: never downloaded, or changed in
    // Harvest since. Changed (stale) files are left out of the zip.
    const missing = await missingReceipts(db);
    const missingSet = new Set(missing);

    // Only files for expenses that currently have a receipt in Harvest: a
    // receipt Harvest removed, or a row whose expense is gone, is not exported.
    // Contents are read one at a time below: they can be large.
    const stored = await rows<{
      expense_id: number;
      file_name: string;
      content_type: string | null;
      sha256: string;
    }>(
      db,
      `SELECT r.expense_id, r.file_name, r.content_type, r.sha256
         FROM expense_receipts r
         JOIN expenses e ON e.id = r.expense_id
        WHERE ${HAS_RECEIPT}
        ORDER BY r.expense_id`,
    );
    const receipts: Manifest["receipts"] = [];
    for (const r of stored) {
      if (missingSet.has(r.expense_id)) continue;
      const [row] = await rows<{ content: Buffer }>(
        db,
        "SELECT content FROM expense_receipts WHERE expense_id = @id",
        { id: r.expense_id },
      );
      const content = row!.content;
      const sha256 = createHash("sha256").update(content).digest("hex");
      if (sha256 !== r.sha256.toLowerCase()) {
        throw new Error(
          `Receipt for expense ${r.expense_id} does not match its stored sha256 ` +
            `(stored ${r.sha256}, content ${sha256}); refusing to export a corrupt file`,
        );
      }
      const path = receiptPath(r.expense_id, r.file_name);
      // Receipts are mostly PDFs and images, already compressed.
      await addEntry(path, [content], { compress: false });
      receipts.push({
        expense_id: r.expense_id,
        path,
        file_name: r.file_name,
        content_type: r.content_type,
        sha256,
        size: content.length,
      });
    }

    const manifest: Manifest = {
      format: "hayloft-export",
      format_version: 1,
      exported_at: exportedAt,
      hayloft_version: hayloftVersion(),
      tables,
      receipts,
      missing_receipts: missing,
    };
    // Last entry: its counts are the rows actually written above.
    zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2) + "\n"), "manifest.json");
    zip.end();
    await Promise.race([written, failed]);
    return manifest;
  } catch (err) {
    zip.outputStream.unpipe(file);
    file.destroy();
    if (!file.closed) await once(file, "close").catch(() => {});
    throw err;
  }
}

/**
 * Writes the export bundle to `outPath`. All tables are read from one
 * database snapshot, so counts, rows and receipts agree with each other.
 * The zip is written beside `outPath` and renamed into place on success; on
 * failure nothing is left behind.
 *
 * `missing_receipts` lists expenses whose receipt in Harvest was never
 * downloaded or has changed since (those stale files are not written);
 * deciding whether that is acceptable is the caller's job.
 */
export async function writeBundle(outPath: string): Promise<Manifest> {
  return (await exportBundle(outPath)).manifest;
}

/**
 * writeBundle, also returning the fetch status of every exported resource as
 * of the exported snapshot (not part of the manifest).
 */
export async function exportBundle(
  outPath: string,
): Promise<{ manifest: Manifest; fetchStatus: FetchStatus[] }> {
  const partial = `${outPath}.partial-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    const result = await withTx(async (db) => {
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      const status = await fetchStatus(db);
      return { manifest: await writeZip(partial, db), fetchStatus: status };
    });
    await rename(partial, outPath);
    return result;
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }
}
