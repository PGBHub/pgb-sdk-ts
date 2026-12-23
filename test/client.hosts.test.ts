// Which host serves which route. A project's own address serves auth, storage,
// mail, functions and SQL; data, actions, schema and management routes are only
// served by the shared API host.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../src/client.js";

const originalFetch = globalThis.fetch;
const ENV = ["PGBHUB_API_URL", "PGBHUB_PROJECT_DOMAIN", "PGBHUB_ENDPOINT", "PGBHUB_PROJECT_URL", "PGBHUB_PROJECT_ID", "PGBHUB_DATABASE"];

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const k of ENV) delete process.env[k];
});

async function urls(client: any, calls: Array<() => Promise<unknown>>): Promise<string[]> {
  const seen: string[] = [];
  (globalThis as any).fetch = async (url: string) => {
    seen.push(url);
    return { ok: true, status: 200, json: async () => ({ rows: [], actions: [] }), text: async () => "{}", headers: { get: () => null } } as any;
  };
  for (const call of calls) await call().catch(() => undefined);
  return seen;
}

test("the quickstart sends data, actions and schema to the API host and auth to the project address", async () => {
  for (const client of [createClient("shop", { key: "pgb_pub_k" }), createClient({ projectId: "shop", apiKey: "pgb_pub_k" })]) {
    const c = client as any;
    const seen = await urls(c, [
      () => c.table("users").find(),
      () => c.invokeAction("saveUser"),
      () => c.getSchema(),
      () => c.actions.$list(),
      () => c.cron.list(),
      () => c.auth.getSettings(),
      () => c.db.query("select 1"),
    ]);
    assert.deepEqual(seen.map((u) => new URL(u).host), [
      "console.pgbhub.com", "console.pgbhub.com", "console.pgbhub.com", "console.pgbhub.com", "console.pgbhub.com",
      "shop.pgbhub.app", "shop.pgbhub.app",
    ]);
  }
});

test("another endpoint serves everything itself, and PGBHUB_API_URL overrides", async () => {
  const local = createClient("http://localhost:4000") as any;
  assert.deepEqual(await urls(local, [() => local.table("t").find()]), ["http://localhost:4000/v1/data/find"]);

  process.env.PGBHUB_PROJECT_DOMAIN = "example.test";
  const own = createClient({ projectId: "shop" }) as any;
  assert.deepEqual(await urls(own, [() => own.table("t").find()]), ["https://shop.example.test/v1/data/find"]);

  delete process.env.PGBHUB_PROJECT_DOMAIN;
  process.env.PGBHUB_API_URL = "http://api.local/";
  const over = createClient({ projectId: "shop" }) as any;
  assert.deepEqual(await urls(over, [() => over.table("t").find()]), ["http://api.local/v1/data/find"]);
});
