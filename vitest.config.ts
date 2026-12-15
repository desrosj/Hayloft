import { defineConfig } from "vitest/config";

// Tests share one Postgres database, so files must run one at a time.
process.env.DATABASE_URL ??= "postgresql://hayloft:dev@localhost:5432/hayloft_test";

export default defineConfig({
  test: {
    fileParallelism: false,
    env: {
      HARVEST_ACCOUNT_ID: "1",
      HARVEST_ACCESS_TOKEN: "tok_test_secret",
    },
  },
});
