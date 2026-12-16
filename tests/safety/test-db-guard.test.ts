import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { assertTestDatabase, databaseName } from "../helpers/test-db-guard.js";

describe("databaseName", () => {
  it("reads the database the pg driver would connect to", () => {
    expect(databaseName("postgresql://hayloft:dev@localhost:5432/hayloft_test")).toBe("hayloft_test");
    expect(databaseName("postgresql://h/hayloft_test?sslmode=disable")).toBe("hayloft_test");
    // The path wins over a `database` query parameter, as in pg.
    expect(databaseName("postgresql://h/prod?database=x_test")).toBe("prod");
    expect(databaseName("postgresql://h/hayloft%5Ftest")).toBe("hayloft_test");
    expect(databaseName("/var/run/postgresql hayloft_test")).toBe("hayloft_test");
    expect(databaseName("postgresql://h")).toBeNull();
    expect(databaseName("postgresql://h/")).toBeNull();
    expect(databaseName("")).toBeNull();
  });
});

describe("assertTestDatabase", () => {
  it("accepts only databases whose name ends in _test", () => {
    expect(() => assertTestDatabase("postgresql://u@localhost/hayloft_test")).not.toThrow();
    for (const url of [
      undefined,
      "",
      "postgresql://u@localhost/hayloft",
      "postgresql://u@db.example.com:5432/railway",
      "postgresql://u@localhost/hayloft_test_old",
      "postgresql://u@localhost/?database=hayloft_test",
      "postgresql://u@localhost/prod?database=hayloft_test",
      "/var/run/postgresql prod",
    ]) {
      expect(() => assertTestDatabase(url), String(url)).toThrow(/_test/);
    }
  });

  it("never echoes credentials from the URL", () => {
    expect(() => assertTestDatabase("postgresql://u:s3cret@localhost/prod")).toThrow(
      /^(?!.*s3cret)/s,
    );
  });
});

describe("vitest globalSetup", () => {
  it("aborts the whole run when DATABASE_URL is not a _test database", () => {
    // Port 1 on loopback: even without the guard nothing could be reached.
    const run = spawnSync(
      process.execPath,
      ["node_modules/vitest/vitest.mjs", "run", "tests/scripts/retainer-report.test.ts"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          DATABASE_URL: "postgresql://nobody@127.0.0.1:1/hayloft",
          NO_COLOR: "1",
          FORCE_COLOR: "0",
        },
        timeout: 60_000,
      },
    );
    const output = run.stdout + run.stderr;

    expect(run.status, output).not.toBe(0);
    expect(output).toMatch(/must end in _test/);
    expect(output).not.toMatch(/Tests\s+\d+ passed/);
  });
});

describe("test files", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
    );

  it("drop the schema only through the guarded resetDb helper", () => {
    const offenders = files("tests")
      .map((f) => relative(".", f))
      .filter((f) => f !== join("tests", "helpers", "db.ts") && f !== relative(".", __filename))
      .filter((f) => /DROP\s+SCHEMA/i.test(readFileSync(f, "utf8")));

    expect(offenders).toEqual([]);
  });
});
