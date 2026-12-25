import { existsSync } from "node:fs";
import { join, resolve, relative, sep, isAbsolute } from "node:path";

/** The Bun that runs the engine also runs scripts. In the app it is the bundled sidecar. */
export const BUN = process.execPath;

/** Whether this is the engine built into the app (runner.js and host.js sit next to it), not the .ts source. */
export const BUNDLED = existsSync(join(import.meta.dir, "runner.js"));

const entry = (name: string) => join(import.meta.dir, `${name}.${BUNDLED ? "js" : "ts"}`);
export const RUNNER = entry("runner");
export const HOST = entry("host");

/** The SDK source copied into each workspace at .yenae/sdk. */
export const SDK_SOURCE = existsSync(join(import.meta.dir, "sdk", "index.ts"))
  ? join(import.meta.dir, "sdk", "index.ts")
  : join(import.meta.dir, "..", "..", "sdk", "src", "index.ts");

/** How the engine starts Bun for a script: \`bun runner.js <describe|run> <entry>\`. */
export const RUN_SCRIPT = [BUN, RUNNER];

export const toPosix = (p: string) => p.split(sep).join("/");

/** Resolve a workspace-relative path, refusing anything outside the workspace. */
export function insideWorkspace(workspace: string, rel: string): string {
  const abs = resolve(workspace, rel);
  const r = relative(workspace, abs);
  if (r.startsWith("..") || isAbsolute(r)) throw new Error(`Path is outside the workspace: ${rel}`);
  return abs;
}

/** "30s" | "10m" | "2h" | "1d" | "15" (minutes) -> milliseconds. */
export function parseEvery(every: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|hr|d|day)?s?\s*$/i.exec(every);
  if (!m) throw new Error(`Can't read interval "${every}". Use e.g. 30s, 10m, 2h, 1d, or a cron like 0 9 * * 1-5.`);
  const n = Number(m[1]);
  const unit = (m[2] ?? "m").toLowerCase()[0];
  const ms = n * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit as "s" | "m" | "h" | "d"];
  if (ms < 10_000) throw new Error("The shortest interval is 10 seconds.");
  return ms;
}
