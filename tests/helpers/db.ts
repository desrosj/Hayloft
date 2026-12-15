import { exec } from "../../src/lib/db.js";
import { migrate } from "../../src/db/migrate.js";

/**
 * Drops and recreates schema `public`, then re-applies schema.sql.
 * Refuses to run unless DATABASE_URL points at a database named `*_test`.
 */
export async function resetDb(): Promise<void> {
  const url = process.env.DATABASE_URL ?? "";
  const dbName = url.split("?")[0]!.split("/").pop() ?? "";
  if (!dbName.endsWith("_test")) {
    throw new Error(
      `resetDb refused: DATABASE_URL database "${dbName}" must end in _test`,
    );
  }
  await exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate();
}
