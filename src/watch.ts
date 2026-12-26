/**
 * `pgb containers watch`: follow a container deploy live in the terminal, like `gh run watch` does for a
 * GitHub Actions run. Prints the build log as it grows and the status as it changes, then a one-line result.
 *
 * Uses the Console API only:
 *   GET /api/v1/projects/{project}/containers
 *   GET /api/v1/projects/{project}/containers/{container}/builds
 *   GET /api/v1/projects/{project}/containers/{container}/builds/{build}
 * Works with an account API key or a project secret key that may use Containers.
 */

/** Statuses after which a deploy no longer changes. "running" is a deploy that went live. */
const FINISHED = new Set(["running", "failed", "cancelled", "canceled", "superseded", "stopped"]);

export interface WatchOptions {
  endpoint: string;
  apiKey?: string;
  project: string;
  /** Container id or name. Optional when the project has exactly one container. */
  container?: string;
  /** A build id; default the latest deploy. */
  build?: string;
  /** Seconds between checks (default 3). */
  interval?: number;
  /** Exit 1 when the deploy did not go live (like `gh run watch --exit-status`). */
  exitStatus?: boolean;
  /** Write a line (default stdout). */
  write?: (text: string) => void;
  /** Wait, in milliseconds (tests replace it). */
  sleep?: (ms: number) => Promise<void>;
  /** Give up after this many checks in a row fail (default 10). */
  maxFailures?: number;
}

export class WatchError extends Error {}

interface Container { id?: string; name?: string; status?: string }
interface Build {
  id: string;
  status?: string;
  log_text?: string | null;
  error_message?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  commit_sha?: string | null;
  commit_message?: string | null;
  triggered_by?: string | null;
}

async function getJson(opts: WatchOptions, path: string): Promise<any> {
  const url = opts.endpoint.replace(/\/+$/, "") + path;
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Accept: "application/json", ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}) },
    });
  } catch (err) {
    throw new WatchError(`Could not reach ${opts.endpoint}: ${(err as Error).message}`);
  }
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok || (body && body.success === false)) {
    const reason = (body && (body.error || body.detail)) || `HTTP ${res.status}`;
    const err = new WatchError(typeof reason === "string" ? reason : JSON.stringify(reason));
    (err as any).status = res.status;
    throw err;
  }
  return body;
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

export function isFinished(status: string | undefined | null): boolean {
  return FINISHED.has(String(status || "").toLowerCase());
}

/** Words for a status, as the Console shows them. */
export function describeStatus(status: string | undefined | null): string {
  switch (String(status || "").toLowerCase()) {
    case "queued": return "Queued";
    case "waiting": return "Waiting for a build slot";
    case "switching": return "Switching traffic to the new version";
    case "cancelling": return "Cancelling";
    case "running": return "Live";
    case "failed": return "Failed";
    case "cancelled":
    case "canceled": return "Cancelled";
    case "superseded": return "Replaced by a newer deploy";
    case "stopped": return "Stopped";
    default: return status ? `Building (${status})` : "Building";
  }
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

/** Remove terminal colour codes and carriage-return progress so the output reads cleanly when piped. */
export function cleanLog(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r(?!\n)/g, "\n");
}

export async function resolveContainer(opts: WatchOptions): Promise<Container> {
  const body = await getJson(opts, `/api/v1/projects/${enc(opts.project)}/containers`);
  const containers: Container[] = Array.isArray(body?.containers) ? body.containers : [];
  if (!opts.container) {
    if (containers.length === 1) return containers[0];
    if (!containers.length) throw new WatchError(`Project '${opts.project}' has no containers.`);
    throw new WatchError(
      "This project has several containers; name one: " + containers.map((c) => c.name || c.id).join(", "),
    );
  }
  const wanted = opts.container.toLowerCase();
  const found = containers.find((c) => String(c.id || "").toLowerCase() === wanted)
    || containers.find((c) => String(c.name || "").toLowerCase() === wanted);
  if (!found) {
    const names = containers.map((c) => c.name || c.id).join(", ") || "none";
    throw new WatchError(`No container '${opts.container}' in project '${opts.project}'. Containers: ${names}.`);
  }
  return found;
}

/**
 * Follow one deploy until it finishes. Returns the process exit code: 0, or 1 when `exitStatus` is set and the
 * deploy did not go live.
 */
export async function watchContainer(opts: WatchOptions): Promise<number> {
  const write = opts.write || ((t: string) => process.stdout.write(t + "\n"));
  const sleep = opts.sleep || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const intervalMs = Math.max(1, opts.interval ?? 3) * 1000;
  const maxFailures = opts.maxFailures ?? 10;

  const container = await resolveContainer(opts);
  const cid = String(container.id || container.name);
  const base = `/api/v1/projects/${enc(opts.project)}/containers/${enc(cid)}/builds`;

  let buildId = opts.build;
  if (!buildId) {
    const list = await getJson(opts, base);
    const builds: Build[] = Array.isArray(list?.builds) ? list.builds : [];
    if (!builds.length) throw new WatchError(`Container '${container.name || cid}' has no deploys yet.`);
    buildId = builds[0].id;
  }

  let printed = 0;
  let lastStatus = "";
  let failures = 0;
  let first = true;
  for (;;) {
    let build: Build;
    try {
      build = (await getJson(opts, `${base}/${enc(buildId)}`)).build;
      failures = 0;
    } catch (err) {
      const status = (err as any).status;
      if (status === 401 || status === 403 || status === 404) throw err;
      failures += 1;
      if (failures >= maxFailures) throw new WatchError(`Gave up after ${failures} failed checks: ${(err as Error).message}`);
      await sleep(Math.min(intervalMs * 2 ** failures, 30_000));
      continue;
    }

    if (first) {
      first = false;
      const commit = build.commit_sha ? ` · commit ${String(build.commit_sha).slice(0, 7)}` : "";
      const msg = build.commit_message ? ` "${String(build.commit_message).split("\n")[0].slice(0, 72)}"` : "";
      write(`Watching deploy ${build.id} of ${container.name || cid}${commit}${msg}`);
    }

    const log = cleanLog(String(build.log_text || ""));
    if (log.length < printed) printed = 0; // the log was replaced: print it again from the start
    if (log.length > printed) {
      const fresh = log.slice(printed);
      const end = isFinished(build.status) ? fresh.length : fresh.lastIndexOf("\n") + 1; // whole lines while running
      if (end > 0) {
        write(fresh.slice(0, end).replace(/\n$/, ""));
        printed += end;
      }
    }

    const status = String(build.status || "");
    if (status !== lastStatus) {
      lastStatus = status;
      if (!isFinished(status)) write(`→ ${describeStatus(status)}`);
    }

    if (isFinished(status)) {
      const took = build.started_at && build.finished_at
        ? formatDuration(Date.parse(build.finished_at) - Date.parse(build.started_at)) : "";
      const live = status.toLowerCase() === "running";
      if (live) write(`✓ Deploy is live${took ? ` (${took})` : ""}`);
      else {
        const why = build.error_message ? `: ${String(build.error_message).split("\n")[0]}` : "";
        write(`✕ ${describeStatus(status)}${took ? ` after ${took}` : ""}${why}`);
      }
      return live || !opts.exitStatus ? 0 : 1;
    }
    await sleep(intervalMs);
  }
}

/** `pgb containers list`: the project's containers with their state. */
export async function listContainers(opts: WatchOptions): Promise<void> {
  const write = opts.write || ((t: string) => process.stdout.write(t + "\n"));
  const body = await getJson(opts, `/api/v1/projects/${enc(opts.project)}/containers`);
  const containers: Container[] = Array.isArray(body?.containers) ? body.containers : [];
  if (!containers.length) {
    write(`Project '${opts.project}' has no containers.`);
    return;
  }
  for (const c of containers) write(`${String(c.name || c.id).padEnd(28)} ${String(c.status || "").padEnd(12)} ${c.id || ""}`);
}

/** `pgb containers builds <container>`: recent deploys, newest first. */
export async function listBuilds(opts: WatchOptions, limit = 10): Promise<void> {
  const write = opts.write || ((t: string) => process.stdout.write(t + "\n"));
  const container = await resolveContainer(opts);
  const cid = String(container.id || container.name);
  const body = await getJson(opts, `/api/v1/projects/${enc(opts.project)}/containers/${enc(cid)}/builds`);
  const builds: Build[] = Array.isArray(body?.builds) ? body.builds : [];
  if (!builds.length) {
    write(`Container '${container.name || cid}' has no deploys yet.`);
    return;
  }
  for (const b of builds.slice(0, limit)) {
    const mark = String(b.status) === "running" ? "✓" : String(b.status) === "failed" ? "✕" : isFinished(b.status) ? "·" : "…";
    const commit = b.commit_sha ? String(b.commit_sha).slice(0, 7) : "";
    const msg = b.commit_message ? String(b.commit_message).split("\n")[0].slice(0, 50) : "";
    write(`${mark} ${String(b.id).padEnd(24)} ${describeStatus(b.status).padEnd(28)} ${String(b.started_at || "").slice(0, 16).replace("T", " ")}  ${commit} ${msg}`.trimEnd());
  }
}
