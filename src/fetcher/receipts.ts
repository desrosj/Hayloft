import { createHash } from "node:crypto";
import { harvestAuthHeaders, harvestFetch } from "../lib/harvest.js";
import { q, qScalar } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import { RESOURCES_BY_NAME } from "./resources.js";
import { upsertBatch } from "./upsert.js";

/**
 * Receipt files hang off expenses (`expenses.receipt.url`). Once the Harvest
 * account is cancelled they are gone for good, so a receipt that cannot be
 * fetched is always reported in `failed` — never skipped silently.
 */

export type ReceiptResult = {
  downloaded: number;
  skipped: number;
  failed: { expenseId: number; error: string }[];
};

interface ReceiptMeta {
  url?: string | null;
  file_name?: string | null;
  file_size?: number | null;
  content_type?: string | null;
}

/** A busy receipt host (429/5xx) gets one retry, after at most this wait. */
const MAX_RETRY_WAIT_MS = 30_000;
/** The wait before that retry when the host sends no usable Retry-After. */
const DEFAULT_RETRY_WAIT_MS = 1_000;
/** Per request, including reading the body. */
const REQUEST_TIMEOUT_MS = 60_000;

/** How receipt GETs wait and time out; injectable so tests need not sleep. */
interface Http {
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
}

/** Milliseconds to wait for a Retry-After header (seconds or HTTP date), capped. */
function retryWaitMs(retryAfter: string | null): number {
  if (retryAfter === null || retryAfter.trim() === "") return DEFAULT_RETRY_WAIT_MS;
  const seconds = Number(retryAfter);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
  if (!Number.isFinite(ms)) return DEFAULT_RETRY_WAIT_MS;
  return Math.min(Math.max(ms, 0), MAX_RETRY_WAIT_MS);
}

/** Statuses that mean "this URL needs auth or has gone stale". */
const STALE_OR_AUTH = new Set([401, 403, 404]);

/** Harvest credentials are only ever sent to Harvest's own hosts over HTTPS. */
function isHarvestHost(url: string): boolean {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    return (
      u.protocol === "https:" &&
      (h === "harvestapp.com" ||
        h.endsWith(".harvestapp.com") ||
        h === "getharvest.com" ||
        h.endsWith(".getharvest.com"))
    );
  } catch {
    return false;
  }
}

type Attempt =
  | { ok: true; bytes: Buffer; contentType: string | null }
  | { ok: false; status: number | null; error: string };

const isHtml = (type: string | null | undefined) => /^\s*text\/html\b/i.test(type ?? "");

/** What Harvest's receipt metadata says the file should look like. */
interface Expected {
  contentType: string | null | undefined;
  /** byte length, when Harvest gives one */
  size: number | null;
}

const expectedOf = (meta: ReceiptMeta): Expected => ({
  contentType: meta.content_type,
  size: typeof meta.file_size === "number" ? meta.file_size : null,
});

async function get(
  url: string,
  headers: Record<string, string>,
  expected: Expected,
  http: Http,
): Promise<Attempt> {
  const request = () =>
    fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(http.timeoutMs) });
  try {
    let res = await request();
    if (res.status === 429 || res.status >= 500) {
      const wait = retryWaitMs(res.headers.get("retry-after"));
      await res.body?.cancel().catch(() => {});
      logger.warn({ status: res.status, wait }, "receipt host busy; retrying once");
      await http.sleep(wait);
      res = await request();
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    // An HTML page where the receipt is not HTML is a sign-in page reached via
    // redirect: treat it as "needs auth" rather than storing it as the receipt.
    if (isHtml(res.headers.get("content-type")) && !isHtml(expected.contentType)) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: 401, error: "HTML page instead of the receipt (sign-in?)" };
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    // A truncated or substituted file is a failed attempt, handled like an
    // auth/stale failure so the retry chain continues.
    if (expected.size !== null && bytes.length !== expected.size) {
      return {
        ok: false,
        status: 401,
        error: `size mismatch: Harvest says ${expected.size} bytes, got ${bytes.length}`,
      };
    }
    return { ok: true, bytes, contentType: res.headers.get("content-type") };
  } catch (err) {
    return { ok: false, status: null, error: (err as Error).message ?? String(err) };
  }
}

/**
 * GET the file without auth; on 401/403/404 retry once with Harvest auth
 * headers (Harvest hosts only). Returns the last attempt; appends what failed
 * to `trail`, for error messages.
 */
async function fetchFile(
  url: string,
  expected: Expected,
  trail: string[],
  http: Http,
): Promise<Attempt> {
  let attempt = await get(url, {}, expected, http);
  if (attempt.ok) return attempt;
  trail.push(`receipt URL: ${attempt.error}`);
  if (attempt.status !== null && STALE_OR_AUTH.has(attempt.status) && isHarvestHost(url)) {
    attempt = await get(url, harvestAuthHeaders(), expected, http);
    if (!attempt.ok) trail.push(`with Harvest auth: ${attempt.error}`);
  }
  return attempt;
}

async function storeReceipt(
  expenseId: number,
  meta: ReceiptMeta,
  file: { bytes: Buffer; contentType: string | null },
) {
  await q(
    `
    INSERT INTO expense_receipts
      (expense_id, file_name, content_type, file_size, sha256, content, downloaded_at)
    VALUES (@id, @file_name, @content_type, @file_size, @sha256, @content, now())
    ON CONFLICT (expense_id) DO UPDATE SET
      file_name = EXCLUDED.file_name,
      content_type = EXCLUDED.content_type,
      file_size = EXCLUDED.file_size,
      sha256 = EXCLUDED.sha256,
      content = EXCLUDED.content,
      downloaded_at = EXCLUDED.downloaded_at
    `,
    {
      id: expenseId,
      file_name: fallbackFileName(expenseId, meta.file_name),
      content_type: meta.content_type ?? file.contentType,
      // Same rule as RECEIPTS_TO_DOWNLOAD_SQL: only a JSON number counts as a size.
      file_size: typeof meta.file_size === "number" ? meta.file_size : null,
      sha256: createHash("sha256").update(file.bytes).digest("hex"),
      content: file.bytes,
    },
  );
}

/** Must match the COALESCE in RECEIPTS_TO_DOWNLOAD_SQL so a name-less receipt isn't re-fetched forever. */
function fallbackFileName(expenseId: number, name: string | null | undefined): string {
  return name ?? `receipt-${expenseId}`;
}

/** Expense `e` currently has a receipt in Harvest. */
export const HAS_RECEIPT = `e.receipt IS NOT NULL AND jsonb_typeof(e.receipt) = 'object'`;

/**
 * Expenses whose receipt is missing from expense_receipts, or whose Harvest
 * file_name/file_size no longer match what we stored: the downloader's work
 * list, and the export's "missing receipts". Selects `id, receipt`.
 */
export const RECEIPTS_TO_DOWNLOAD_SQL = `
  SELECT e.id, e.receipt
  FROM expenses e
  LEFT JOIN expense_receipts r ON r.expense_id = e.id
  WHERE ${HAS_RECEIPT}
    AND (
      r.expense_id IS NULL
      OR r.file_name IS DISTINCT FROM COALESCE(e.receipt->>'file_name', 'receipt-' || e.id)
      OR r.file_size IS DISTINCT FROM (
        CASE WHEN jsonb_typeof(e.receipt->'file_size') = 'number'
             THEN (e.receipt->>'file_size')::numeric END
      )
    )
  ORDER BY e.id
`;

/**
 * Try to download and store one receipt. Returns true when stored; otherwise
 * `trail` explains every failed step. May throw (storage, upsert, config):
 * the caller records that together with the trail so far.
 */
async function downloadOne(
  expenseId: number,
  meta: ReceiptMeta,
  trail: string[],
  http: Http,
): Promise<boolean> {
  if (meta.url) {
    const first = await fetchFile(meta.url, expectedOf(meta), trail, http);
    if (first.ok) {
      await storeReceipt(expenseId, meta, first);
      return true;
    }
    if (first.status === null || !STALE_OR_AUTH.has(first.status)) return false;
  } else {
    trail.push("no receipt URL stored");
  }

  // The stored URL is stale or unauthorised: ask Harvest for the expense again
  // (it carries a fresh receipt URL) and retry once.
  let fresh: Record<string, unknown>;
  try {
    fresh = await harvestFetch<Record<string, unknown>>(`/expenses/${expenseId}`);
  } catch (err) {
    trail.push(`re-fetching expense: ${(err as Error).message ?? String(err)}`);
    return false;
  }
  await upsertBatch(RESOURCES_BY_NAME.get("expenses")!, [fresh]);

  const freshMeta = fresh.receipt as ReceiptMeta | null | undefined;
  if (!freshMeta || typeof freshMeta !== "object" || !freshMeta.url) {
    trail.push("re-fetched expense no longer has a receipt in Harvest");
    return false;
  }
  const freshTrail: string[] = [];
  const second = await fetchFile(freshMeta.url, expectedOf(freshMeta), freshTrail, http);
  trail.push(...freshTrail.map((t) => `fresh ${t}`));
  if (!second.ok) return false;
  await storeReceipt(expenseId, freshMeta, second);
  return true;
}

/**
 * Download every receipt not yet stored (or changed in Harvest) into
 * `expense_receipts`. Per-receipt failures are collected in `failed`; this
 * function does not throw for them.
 */
export async function downloadReceipts(
  opts: {
    onProgress?: (done: number, total: number) => void;
    /** Waits before retrying a busy host; tests pass one that does not sleep. */
    sleep?: (ms: number) => Promise<void>;
    /** Per-request timeout in ms (default 60 s). */
    timeoutMs?: number;
  } = {},
): Promise<ReceiptResult> {
  const http: Http = {
    sleep: opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    timeoutMs: opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
  };
  const withReceipt =
    (await qScalar<number>(`SELECT count(*)::int FROM expenses e WHERE ${HAS_RECEIPT}`)) ?? 0;
  const work = await q<{ id: number; receipt: ReceiptMeta }>(RECEIPTS_TO_DOWNLOAD_SQL);

  const result: ReceiptResult = {
    downloaded: 0,
    skipped: withReceipt - work.length,
    failed: [],
  };

  let done = 0;
  opts.onProgress?.(done, work.length);
  for (const { id, receipt } of work) {
    const trail: string[] = [];
    let stored = false;
    try {
      stored = await downloadOne(id, receipt, trail, http);
    } catch (err) {
      // Never let one receipt abort the run and lose the failures before it.
      trail.push(`unexpected error: ${(err as Error).message ?? String(err)}`);
    }
    if (stored) {
      result.downloaded++;
    } else {
      const error = trail.join("; ") || "unknown failure";
      result.failed.push({ expenseId: id, error });
      logger.warn({ expenseId: id, err: error }, "receipt download failed");
    }
    done++;
    opts.onProgress?.(done, work.length);
  }
  return result;
}
