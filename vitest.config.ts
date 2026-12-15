import { defineConfig } from "vitest/config";

// Tests share one Postgres database, so files must run one at a time.
process.env.DATABASE_URL ??= "postgresql://hayloft:dev@localhost:5432/hayloft_test";

export default defineConfig({
  test: {
    fileParallelism: false,
    // Aborts the run unless DATABASE_URL is a *_test database.
    globalSetup: ["./tests/global-setup.ts"],
    env: {
      HARVEST_ACCOUNT_ID: "1",
      HARVEST_ACCESS_TOKEN: "tok_test_secret",
    },
  },
});
