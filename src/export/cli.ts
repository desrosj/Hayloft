import { randomBytes } from "node:crypto";
import { rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { Command } from "commander";
import { closePool } from "../lib/db.js";
import { fetchOrder } from "../fetcher/resources.js";
import { exportResources } from "./tables.js";
import {
  type FetchStatus,
  exportBundle,
  fetchStatus,
  incompleteFetches,
  missingReceipts,
} from "./bundle.js";

const program = new Command();

program
  .name("export")
  .description("Write the whole archive as one migration export bundle (zip)")
  .requiredOption("-o, --out <file>", "Zip file to write, e.g. hayloft-export.zip")
  .option(
    "--allow-missing-receipts",
    "Write the bundle even if some expense receipts are not downloaded or out of date",
  )
  .option(
    "--allow-incomplete-fetch",
    "Write the bundle even if a resource's last fetch failed or it was never fully fetched",
  )
  .parse(process.argv);

const opts = program.opts<{
  out: string;
  allowMissingReceipts?: boolean;
  allowIncompleteFetch?: boolean;
}>();

const out = resolve(opts.out);
// Written beside --out and renamed into place only once the export is
// accepted, so a failed or refused export never leaves a partial zip there.
const tmp = `${out}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
let exitCode = 0;

const describeMissing = (missing: number[]) =>
  `${missing.length} expense receipt(s) not downloaded, or changed in Harvest since (expense ids): ${missing.join(", ")}`;

function refuseMissing(missing: number[]) {
  console.error(`✗ ${describeMissing(missing)}`);
  console.error("  Download them first, then export again:");
  console.error("  run: npm run fetch -- --resource expense_receipts");
  console.error("  (or pass --allow-missing-receipts to export without them)\n");
  exitCode = 1;
}

type Incomplete = ReturnType<typeof incompleteFetches>;

/** One line, short enough for a terminal: Harvest errors can carry a body. */
const brief = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 100 ? `${line.slice(0, 99)}…` : line;
};

function printFetchStatus(status: FetchStatus[]) {
  const width = Math.max(...status.map((s) => s.resource.length));
  const incomplete = new Map(incompleteFetches(status).map((i) => [i.resource, i.reason]));
  console.log("Fetch status of each exported resource (from `npm run fetch`):\n");
  for (const s of status) {
    const text =
      incomplete.get(s.resource) ?? `fully fetched ${s.last_full_sync_at!.toISOString()}`;
    console.log(`  ${s.resource.padEnd(width)}  ${brief(text)}`);
  }
  console.log();
}

const describeIncomplete = (incomplete: Incomplete) =>
  `${incomplete.length} resource(s) not completely fetched from Harvest: ${incomplete
    .map((i) => i.resource)
    .join(", ")}`;

function refuseIncomplete(incomplete: Incomplete) {
  console.error(`✗ ${describeIncomplete(incomplete)}`);
  for (const i of incomplete) console.error(`  - ${i.resource}: ${brief(i.reason)}`);
  // In fetch order: a parent (e.g. invoices) before what is fetched per parent
  // row (its payments and messages).
  const order = fetchOrder().map((r) => r.name);
  const names = incomplete
    .map((i) => i.resource)
    .sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const all = names.length === exportResources().length;
  console.error("  Fetch them again, in this order, then export again:");
  console.error(`  run: npm run fetch${all ? "" : ` -- --resource ${names.join(",")}`}`);
  if (!all) console.error("  or, simplest, fetch everything: npm run fetch");
  console.error("  A resource Harvest refuses (403/404/422) keeps failing: check the token's");
  console.error("  permissions (a 404 can also be a record deleted in Harvest: see");
  console.error('  "Deleted records" in docs/export-format.md), or pass --allow-incomplete-fetch');
  console.error("  to export what the archive holds.\n");
  exitCode = 1;
}

try {
  // Refuse before writing anything, rather than after a full export.
  const status = await fetchStatus();
  printFetchStatus(status);
  const incompleteUpFront = opts.allowIncompleteFetch ? [] : incompleteFetches(status);
  if (incompleteUpFront.length > 0) refuseIncomplete(incompleteUpFront);
  const missingUpFront = opts.allowMissingReceipts ? [] : await missingReceipts();
  if (missingUpFront.length > 0) refuseMissing(missingUpFront);

  if (exitCode === 0) {
    console.log(`Exporting to ${out} ...\n`);
    const { manifest, fetchStatus: snapshotStatus } = await exportBundle(tmp);

    const width = Math.max(...Object.keys(manifest.tables).map((t) => t.length));
    for (const [table, count] of Object.entries(manifest.tables)) {
      console.log(`  ${table.padEnd(width)}  ${count}`);
    }
    const n = manifest.receipts.length;
    console.log(`\n  ${n} receipt file${n === 1 ? "" : "s"}\n`);

    // Checked again from the export's own snapshot: a fetch may have run since.
    const missing = manifest.missing_receipts;
    if (missing.length > 0 && opts.allowMissingReceipts) {
      console.warn(`⚠ ${describeMissing(missing)}`);
      console.warn("  Writing the bundle anyway (--allow-missing-receipts).\n");
    } else if (missing.length > 0) {
      await rm(tmp, { force: true });
      refuseMissing(missing);
    }

    const incomplete = incompleteFetches(snapshotStatus);
    if (incomplete.length > 0 && opts.allowIncompleteFetch) {
      console.warn(`⚠ ${describeIncomplete(incomplete)}`);
      for (const i of incomplete) console.warn(`  - ${i.resource}: ${brief(i.reason)}`);
      console.warn("  Writing the bundle anyway (--allow-incomplete-fetch).\n");
    } else if (incomplete.length > 0) {
      await rm(tmp, { force: true });
      refuseIncomplete(incomplete);
    }

    if (exitCode === 0) {
      await rename(tmp, out);
      console.log(`✓ Wrote ${out}`);
    }
  }
} catch (err) {
  await rm(tmp, { force: true });
  console.error(`✗ Export failed: ${(err as Error).message ?? String(err)}`);
  exitCode = 1;
} finally {
  await closePool();
}

process.exit(exitCode);
