import { exec } from "../../src/lib/db.js";
import { migrate } from "../../src/db/migrate.js";
import { assertTestDatabase } from "./test-db-guard.js";

/**
 * Drops and recreates schema `public`, then re-applies schema.sql.
 * Refuses to run unless DATABASE_URL points at a database named `*_test`.
 * This is the only place tests may drop the schema.
 */
export async function resetDb(): Promise<void> {
  assertTestDatabase(process.env.DATABASE_URL);
  await exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate();
}
