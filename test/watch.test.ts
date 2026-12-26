// `pgb containers watch`: follows one deploy through the Console API until it finishes.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { cleanLog, formatDuration, listBuilds, watchContainer, WatchError } from "../src/watch.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

type Route = (url: string) => { status?: number; body: unknown } | undefined;

function serve(route: Route, seen: Array<{ url: string; auth?: string }> = []) {
  (globalThis as any).fetch = async (url: string, init?: any) => {
    seen.push({ url, auth: init?.headers?.Authorization });
    const hit = route(url);
    if (!hit) return { ok: false, status: 404, json: async () => ({ success: false, error: "not found" }) };
    const status = hit.status ?? 200;
    return { ok: status < 400, status, json: async () => hit.body };
  };
}

const CONTAINERS = { success: true, containers: [{ id: "ct_1", name: "api", status: "running" }, { id: "ct_2", name: "worker" }] };

function run(steps: Array<Record<string, unknown>>, extra: Partial<Parameters<typeof watchContainer>[0]> = {}) {
  let i = 0;
  const out: string[] = [];
  const seen: Array<{ url: string; auth?: string }> = [];
  serve((url) => {
    if (url.endsWith("/api/v1/projects/shop/containers")) return { body: CONTAINERS };
    if (url.endsWith("/containers/ct_1/builds")) return { body: { success: true, builds: [{ id: "b9" }, { id: "b8" }] } };
    if (url.endsWith("/containers/ct_1/builds/b9") || url.endsWith("/containers/ct_1/builds/b8")) {
      const step = steps[Math.min(i++, steps.length - 1)];
      return "http" in step ? { status: step.http as number, body: { success: false, error: "busy" } } : { body: { success: true, build: { id: "b9", ...step } } };
    }
    return undefined;
  }, seen);
  const promise = watchContainer({
    endpoint: "https://console.example/", apiKey: "pgb_sec_x", project: "shop", container: "api",
    write: (t) => out.push(t), sleep: async () => undefined, ...extra,
  });
  return { promise, out, seen };
}

test("prints the log as it grows, each status once, and the result", async () => {
  const { promise, out, seen } = run([
    { status: "queued", log_text: "" },
    { status: "waiting", log_text: "Step 1/3\nStep 2" },
    { status: "waiting", log_text: "Step 1/3\nStep 2/3\n" },
    { status: "running", log_text: "Step 1/3\nStep 2/3\nStep 3/3\n", started_at: "2026-12-26T10:00:00Z", finished_at: "2026-12-26T10:01:05Z", commit_sha: "abcdef123" },
  ]);
  assert.equal(await promise, 0);
  assert.deepEqual(out, [
    "Watching deploy b9 of api",
    "→ Queued",
    "Step 1/3",
    "→ Waiting for a build slot",
    "Step 2/3",
    "Step 3/3",
    "✓ Deploy is live (1m05s)",
  ]);
  assert.ok(seen.every((s) => s.auth === "Bearer pgb_sec_x"));
  assert.ok(seen.every((s) => !s.url.includes("//api")), "no double slash after the endpoint");
});

test("a failed deploy shows why; --exit-status makes it exit 1", async () => {
  const failed = { status: "failed", log_text: "boom\n", error_message: "npm ci exited 1\nmore" };
  const plain = run([failed]);
  assert.equal(await plain.promise, 0);
  assert.equal(plain.out.at(-1), "✕ Failed: npm ci exited 1");
  assert.equal(await run([failed], { exitStatus: true }).promise, 1);
});

test("a chosen build is watched instead of the latest", async () => {
  const { promise, seen } = run([{ status: "running" }], { build: "b8" });
  await promise;
  assert.ok(seen.some((s) => s.url.endsWith("/builds/b8")));
  assert.ok(!seen.some((s) => s.url.endsWith("/builds")), "the list is not needed");
});

test("passing hiccups are retried; a refused key stops at once", async () => {
  const flaky = run([{ http: 502 }, { http: 503 }, { status: "running" }]);
  assert.equal(await flaky.promise, 0);
  await assert.rejects(run([{ http: 403 }]).promise, (e: Error) => e instanceof WatchError && e.message === "busy");
});

test("containers are found by id or name; an unknown one lists the choices", async () => {
  assert.equal(await run([{ status: "running" }], { container: "CT_1" }).promise, 0);
  await assert.rejects(run([{ status: "running" }], { container: "nope" }).promise, /Containers: api, worker\./);
  await assert.rejects(run([{ status: "running" }], { container: undefined }).promise, /several containers; name one: api, worker/);
});

test("builds lists recent deploys with a mark per result", async () => {
  const out: string[] = [];
  serve((url) => {
    if (url.endsWith("/containers")) return { body: CONTAINERS };
    if (url.endsWith("/builds")) return { body: { success: true, builds: [
      { id: "b3", status: "queued" }, { id: "b2", status: "failed" }, { id: "b1", status: "running", commit_sha: "1234567890", commit_message: "Fix\nbody" },
    ] } };
    return undefined;
  });
  await listBuilds({ endpoint: "https://c", project: "shop", container: "api", write: (t) => out.push(t) });
  assert.match(out[0], /^… b3/);
  assert.match(out[1], /^✕ b2 .*Failed/);
  assert.match(out[2], /^✓ b1 .*Live .*1234567 Fix$/);
});

test("helpers", () => {
  assert.equal(cleanLog("\x1b[32mok\x1b[0m\r50%\r100%\n"), "ok\n50%\n100%\n");
  assert.equal(formatDuration(42_000), "42s");
  assert.equal(formatDuration(3_725_000), "1h02m");
});
