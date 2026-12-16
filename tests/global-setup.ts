import { assertTestDatabase } from "./helpers/test-db-guard.js";

/**
 * Runs once before any test file. Aborts the whole run unless DATABASE_URL
 * points at a `*_test` database, so no test can touch a real archive.
 */
export default function setup(): void {
  assertTestDatabase(process.env.DATABASE_URL);
}
