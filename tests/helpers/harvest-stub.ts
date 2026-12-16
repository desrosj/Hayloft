/**
 * Preloaded into a CLI child process by tests (`node --import tsx --import
 * ./tests/helpers/harvest-stub.ts ...`): answers Harvest API requests from
 * the JSON file named by HAYLOFT_TEST_HARVEST_STUB, shaped
 * `{ "/invoices/42/payments": { "status": 200, "body": { ... } } }`
 * (paths without the /v2 prefix). Other Harvest paths answer 404; other
 * hosts are fetched as usual.
 */
import { readFileSync } from "node:fs";

const file = process.env.HAYLOFT_TEST_HARVEST_STUB;
if (file) {
  const routes = JSON.parse(readFileSync(file, "utf8")) as Record<
    string,
    { status?: number; body?: unknown }
  >;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "api.harvestapp.com") return realFetch(input, init);
    const route = routes[url.pathname.replace(/^\/v2/, "")];
    if (!route) return new Response("not found", { status: 404 });
    return Response.json(route.body ?? {}, { status: route.status ?? 200 });
  };
}
