import { randomBytes } from "node:crypto";
import { rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { Command } from "commander";
import { closePool } from "../lib/db.js";
import { missingReceipts, writeBundle } from "./bundle.js";

const program = new Command();

program
  .name("export")
  .description("Write the whole archive as one migration export bundle (zip)")
  .requiredOption("-o, --out <file>", "Zip file to write, e.g. hayloft-export.zip")
  .option(
    "--allow-missing-receipts",
    "Write the bundle even if some expense receipts are not downloaded or out of date",
  )
  .parse(process.argv);

const opts = program.opts<{ out: string; allowMissingReceipts?: boolean }>();

const out = resolve(opts.out);
// Written beside --out and renamed into place only once the export is
// accepted, so a failed or refused export never leaves a partial zip there.
const tmp = `${out}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
let exitCode = 0;

const describeMissing = (missing: number[]) =>
  `${missing.length} expense receipt(s) not downloaded, or changed in Harvest since (expense ids): ${missing.join(", ")}`;

function refuse(missing: number[]) {
  console.error(`✗ ${describeMissing(missing)}`);
  console.error("  Download them first, then export again:");
  console.error("  run: npm run fetch -- --resource expense_receipts");
  console.error("  (or pass --allow-missing-receipts to export without them)\n");
  exitCode = 1;
}

try {
  // Refuse before writing anything, rather than after a full export.
  const missingUpFront = opts.allowMissingReceipts ? [] : await missingReceipts();
  if (missingUpFront.length > 0) {
    refuse(missingUpFront);
  } else {
    console.log(`Exporting to ${out} ...\n`);
    const manifest = await writeBundle(tmp);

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
      refuse(missing);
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
