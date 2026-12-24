// Audit 2026-12-22 re-test: B-3, B-4, C-8, C-9, C-10, C-11, C-12, C-13, E-8.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createClient, PGBError } from "../src/client.js";
import { connectionSettings, generateDeclarationContent } from "../src/cli.js";

type Call = { method: string; url: string; body: any; headers: any };
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function mock(answer: (c: Call) => { status?: number; json?: any }): Call[] {
  const calls: Call[] = [];
  (globalThis as any).fetch = async (url: string, init: any = {}) => {
    const call = { method: init.method || "GET", url, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers };
    calls.push(call);
    const r = answer(call);
    const status = r.status ?? 200;
    return { ok: status < 400, status, json: async () => r.json ?? {}, text: async () => JSON.stringify(r.json ?? {}), headers: { get: () => null } } as any;
  };
  return calls;
}
const paths = (calls: Call[]) => calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
const client = (extra: Record<string, unknown> = {}) => createClient({ endpoint: "https://api.test", apiKey: "pgb_sec_x", ...extra });

test("collection() calls the /v1/collections routes", async () => {
  const doc = { id: "a/1", data: {}, created_at: "", updated_at: "" };
  const calls = mock((c) => ({ json: c.url.endsWith("/find") ? { documents: [doc] } : { document: doc, documents: [doc], count: 1, affected_count: 1 } }));
  const notes = client().collection("notes");
  await notes.insertOne({ n: 1 });
  await notes.find({ n: 1 }, { sort: { n: -1 }, limit: 5 });
  await notes.updateOne({ n: 1 }, { n: 2 });
  await notes.deleteOne({ id: "a/1" });
  await notes.count();
  assert.deepEqual(paths(calls), [
    "POST /v1/collections/notes/insert",
    "POST /v1/collections/notes/find",
    "POST /v1/collections/notes/find",
    "PATCH /v1/collections/notes/documents/a%2F1",
    "DELETE /v1/collections/notes/documents/a%2F1",
    "POST /v1/collections/notes/count",
  ]);
  assert.deepEqual(calls[1].body, { filter: { n: 1 }, sort: { n: -1 }, limit: 5 });
  assert.deepEqual(calls[3].body, { data: { n: 2 } });
  await assert.rejects(notes.deleteOne({}), PGBError);
});

function table(rows: any[]): Call[] {
  return mock((c) => {
    if (!c.url.endsWith("/find")) return { json: { rows: [{}], affected_rows: 1 } };
    const matching = rows.filter((r) => Object.entries(c.body.filter).every(([k, v]) => r[k] === v));
    return { json: { rows: matching.slice(0, c.body.limit) } };
  });
}

test("updateOne and deleteOne write to one row only", async () => {
  let calls = table([{ id: 1, team: "a" }, { id: 2, team: "a" }]);
  const users = client({ database: "d" }).table("users");
  await users.updateOne({ team: "a" }, { name: "x" });
  await users.deleteOne({ team: "a" });
  const writes = calls.filter((c) => !c.url.endsWith("/find"));
  assert.deepEqual(writes.map((c) => c.body.filter), [{ team: "a", id: 1 }, { team: "a", id: 1 }]);

  calls = table([]);
  assert.equal(await users.updateOne({ team: "z" }, { name: "x" }), null);
  assert.deepEqual(await users.deleteOne({ team: "z" }), { affected_rows: 0 });
  assert.ok(calls.every((c) => c.url.endsWith("/find")));
});

test("updateOne/deleteOne refuse when one row cannot be singled out", async () => {
  for (const rows of [[{ team: "a" }, { team: "a" }], [{ id: 1, team: "a" }, { id: 1, team: "a" }]]) {
    const calls = table(rows);
    await assert.rejects(client().table("t").deleteOne({ team: "a" }), (e: any) => e.code === "multiple_rows");
    assert.ok(calls.every((c) => c.url.endsWith("/find")));
  }
  const calls = table([{ id: 1 }]);
  await assert.rejects(client().table<any>("t").deleteOne({ id: undefined }), (e: any) => e.code === "filter_required");
  assert.equal(calls.length, 0);
});

test("from() reads rows through the data API", async () => {
  const calls = mock(() => ({ json: { rows: [] } }));
  await (client() as any).from("users").find();
  assert.deepEqual(paths(calls), ["POST /v1/data/find"]);
});

test("schema, crons, jobs and functions address the key's database", async () => {
  const answer = (c: Call) => ({ json: c.url.endsWith("/sql") ? { rows: [{ database: "shop_db" }] } : { crons: [], jobs: [], functions: [] } });
  let calls = mock(answer);
  const c = client();
  await c.getSchema();
  await c.cron.list();
  await c.jobs.list();
  await c.functions.list();
  assert.deepEqual(paths(calls), [
    "POST /sql",
    "GET /api/v1/databases/shop_db/schema.json",
    "GET /api/v1/databases/shop_db/crons",
    "GET /api/v1/databases/shop_db/jobs",
    "GET /api/v1/databases/shop_db/functions",
  ]);
  assert.equal(calls[0].body.read_only, true);

  calls = mock((call) => ({ json: call.url.endsWith("/projects/shop") ? { resources: { database: { name: "shop_db" } } } : {} }));
  await client({ apiKey: "pgb_live_x", projectId: "shop", endpoint: "https://api.test" }).getSchema();
  assert.deepEqual(paths(calls), ["GET /api/v1/projects/shop", "GET /api/v1/databases/shop_db/schema.json"]);

  calls = mock(answer);
  await client({ database: "named" }).getSchema();
  assert.deepEqual(paths(calls), ["GET /api/v1/databases/named/schema.json"]);
});

test("subscribe reconnects with Last-Event-ID and stops on a refusal", async () => {
  const seen: Array<string | undefined> = [];
  (globalThis as any).fetch = async (_url: string, init: any) => {
    seen.push(init.headers["Last-Event-ID"]);
    if (seen.length === 3) return { ok: false, status: 403, body: null, headers: { get: () => null } } as any;
    return new Response(seen.length === 1 ? 'id: 7\nevent: message\ndata: {"n":1}\n\n' : ": keepalive\n\n");
  };
  const events: unknown[] = [];
  await new Promise<void>((resolve) => {
    client({ retryDelayMs: 1 }).realtime.subscribe("room", (e) => events.push(e.data), () => resolve());
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, [undefined, "7", "7"]);
  assert.deepEqual(events, [{ n: 1 }]);
});

const root = path.resolve(__dirname, "..", "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pgb-cli-"));
const cli = path.join(__dirname, "..", "src", "cli.js");

test("generated declarations type-check", () => {
  const column = { name: "id", data_type: "int", type_ts: "number", nullable: false, is_primary_key: true, is_foreign_key: false };
  const t = (name: string) => ({ name, schema: "public", type: "table", primary_keys: ["id"], columns: [column] });
  const dts = generateDeclarationContent({
    version: "1", database: "d", tables: { users: t("users"), user: t("user") }, relationships: [],
    actions: { saveUser: { name: "saveUser" } },
  });
  const dir = fs.mkdtempSync(path.join(root, "test-dist", "dts-"));
  fs.writeFileSync(path.join(dir, "pgbhub.d.ts"), dts.replace(/"@pgbhub\/sdk"/g, '"../../src/client"'));
  fs.writeFileSync(path.join(dir, "use.ts"), 'import { createClient } from "../../src/client";\nexport const n: Promise<number> = createClient().users.count();\n');
  try {
    execFileSync(process.execPath, [path.join(root, "node_modules", "typescript", "bin", "tsc"), "--noEmit", "--strict", "--skipLibCheck",
      "--target", "ES2022", "--module", "commonjs", "--types", "node", "--ignoreConfig", path.join(dir, "pgbhub.d.ts"), path.join(dir, "use.ts")],
      { cwd: root, stdio: "pipe" });
  } catch (e: any) {
    assert.fail(String(e.stdout));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("init writes a .gitignore for .env, and login saves an owner-only config that is read back", () => {
  const dir = tmp();
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir };
  for (const k of ["PGBHUB_API_KEY", "PGBHUB_ENDPOINT", "PGBHUB_DATABASE"]) delete env[k];
  execFileSync(process.execPath, [cli, "init", "app"], { cwd: dir, env });
  assert.match(fs.readFileSync(path.join(dir, "app", ".gitignore"), "utf-8"), /^\.env$/m);

  const file = path.join(dir, ".pgbhub", "config.json");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, "{}", { mode: 0o644 });
  execFileSync(process.execPath, [cli, "login", "--key", "pgb_sec_saved", "--endpoint", "https://mine.test"], { cwd: dir, env });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const saved = { ...process.env };
  for (const k of ["PGBHUB_API_KEY", "PGBHUB_ENDPOINT", "PGBHUB_DATABASE"]) delete process.env[k];
  try {
    assert.deepEqual(connectionSettings([], dir), { endpoint: "https://mine.test", apiKey: "pgb_sec_saved", database: undefined });
    assert.equal(connectionSettings(["--endpoint", "https://other.test"], dir).apiKey, undefined);
  } finally {
    Object.assign(process.env, saved);
  }
});

test("pgb dev refuses what it does not simulate", async () => {
  const port = 4300 + (process.pid % 500);
  const child = spawn(process.execPath, [cli, "dev", "--port", String(port)], { stdio: "pipe" });
  try {
    await new Promise((resolve) => child.stdout.once("data", resolve));
    for (const p of ["/v1/data/find", "/v1/actions/invoke"]) {
      const res = await originalFetch(`http://127.0.0.1:${port}${p}`, { method: "POST", body: "{}" });
      assert.equal(res.status, 501, p);
      assert.equal(((await res.json()) as any).success, false);
    }
  } finally {
    child.kill();
  }
});
