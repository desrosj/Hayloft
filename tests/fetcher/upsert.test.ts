import { afterAll, describe, expect, it } from "vitest";
import { closePool, qOne, qScalar } from "../../src/lib/db.js";
import { RESOURCES_BY_NAME } from "../../src/fetcher/resources.js";
import { upsertBatch } from "../../src/fetcher/upsert.js";
import { resetDb } from "../helpers/db.js";

afterAll(async () => {
  await closePool();
});

describe("upsertBatch", () => {
  it("flattens nested objects to _id columns and keeps raw_json", async () => {
    await resetDb();
    const def = RESOURCES_BY_NAME.get("projects")!;
    await upsertBatch(def, [{ id: 7, name: "Site", client: { id: 3, name: "Acme" } }]);
    const row = await qOne<{ client_id: number; raw_json: { client: { name: string } } }>(
      "SELECT client_id, raw_json FROM projects WHERE id = 7",
    );
    expect(row!.client_id).toBe(3);
    expect(row!.raw_json.client.name).toBe("Acme");
  });

  it("upserts by id (second write updates, not duplicates)", async () => {
    await resetDb();
    const def = RESOURCES_BY_NAME.get("projects")!;
    await upsertBatch(def, [{ id: 7, name: "First" }]);
    await upsertBatch(def, [{ id: 7, name: "Second" }]);
    expect(await qScalar<number>("SELECT count(*) FROM projects WHERE id = 7")).toBe(1);
    expect(await qScalar<string>("SELECT name FROM projects WHERE id = 7")).toBe("Second");
  });
});

describe("resetDb", () => {
  it("refuses a database not ending in _test", async () => {
    const original = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://hayloft:dev@localhost:5432/hayloft";
    try {
      await expect(resetDb()).rejects.toThrow(/_test/);
    } finally {
      process.env.DATABASE_URL = original;
    }
  });
});
