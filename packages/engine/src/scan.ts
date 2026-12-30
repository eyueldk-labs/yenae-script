import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, extname, join, relative } from "node:path";
import { OLD_API, type ScriptMeta } from "@yenae/script";
import { RUN_SCRIPT, toPosix } from "./paths";
import type { Store } from "./db";
import { Identities } from "./identity";
import { addPackage, ensureInstalled, missingPackage } from "./install";

/**
 * A package: a folder with a package.json, like any Node project. Its entry file (package.json
 * "exports" or "main", else src/index.ts) exports the scripts.
 */
export interface Project {
  /** The folder it was first found in; it stays when the folder is renamed (see identity.ts). */
  id: string;
  /** Workspace-relative folder, e.g. "photo-tools" or "work/reports". */
  folder: string;
  dir: string;
  /** package.json's "displayName", else its "name". */
  name: string;
  /** The entry file, or null when the package has none (then it has no scripts). */
  entry: string | null;
}

export interface ScriptInfo {
  /** "photo-tools" for the package's default export, "photo-tools#rename" for a named one. It stays when either is renamed. */
  id: string;
  /** The package's id. */
  project: string;
  /** The export it is: "default" or a name. */
  export: string;
  /** The package's entry file (what is imported to run it). */
  path: string;
  /** The file where defineScript was called (for the editor and Show in folder). */
  file: string;
  name: string;
  description?: string;
  params: ScriptMeta["params"];
  schedule?: ScriptMeta["schedule"];
  /** Always false now (every script is a defineScript); kept for the window. */
  plain: boolean;
  /** Icon name from defineScript, shown on the script's tile. */
  icon?: string;
  /** The file calls ask itself, so a run can stop and wait for an answer. */
  asks: boolean;
  /** It uses the SDK's old API (field builders, ask.text, show.table, page, actions): the AI can update it. */
  oldApi?: boolean;
  error?: string;
}

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage"]);
const ENTRY_GUESSES = ["src/index.ts", "src/index.tsx", "index.ts", "index.tsx"];

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** package.json "exports" (".", or a plain string) or "main", else src/index.ts or index.ts. */
export function findEntry(dir: string): string | null {
  const pkg = readJson(join(dir, "package.json")) ?? {};
  const ex = pkg.exports;
  const fromExports = typeof ex === "string" ? ex : typeof ex?.["."] === "string" ? ex["."] : (ex?.["."]?.import ?? ex?.["."]?.default ?? ex?.import ?? ex?.default);
  for (const rel of [fromExports, pkg.main, ...ENTRY_GUESSES]) {
    if (typeof rel === "string" && existsSync(join(dir, rel))) return join(dir, rel);
  }
  return null;
}

/** Packages in the scripts folder (a package doesn't contain other packages). */
export function findProjects(workspace: string, depth = 3): Project[] {
  const out: Project[] = [];
  const walk = (dir: string, d: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (dir !== workspace && entries.some((e) => e.isFile() && e.name === "package.json")) {
      const pkg = readJson(join(dir, "package.json")) ?? {};
      const folder = toPosix(relative(workspace, dir));
      const name = [pkg.displayName, pkg.name].find((n) => typeof n === "string" && n.trim()) ?? basename(dir);
      out.push({ id: folder, folder, dir, name, entry: findEntry(dir) });
      return;
    }
    if (d === 0) return;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)) walk(join(dir, e.name), d - 1);
    }
  };
  walk(workspace, depth);
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Scripts in an older layout that this app no longer reads: loose .ts files outside packages,
 * and packages with a scripts/ folder but no entry. Your agent can convert them.
 */
export function findLegacy(workspace: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, d: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (dir !== workspace && entries.some((e) => e.isFile() && e.name === "package.json")) {
      if (!findEntry(dir) && existsSync(join(dir, "scripts"))) out.push(toPosix(relative(workspace, dir)) + "/");
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isFile() && /\.[mc]?[tj]sx?$/.test(e.name) && !e.name.endsWith(".d.ts")) {
        try {
          if (/\bdefineScript\s*\(/.test(readFileSync(p, "utf8"))) out.push(toPosix(relative(workspace, p)));
        } catch {}
      } else if (e.isDirectory() && d > 0 && !e.name.startsWith(".") && !e.name.startsWith("_") && !SKIP_DIRS.has(e.name)) walk(p, d - 1);
    }
  };
  walk(workspace, 3);
  return out.sort();
}

/** "update-extension" -> "Update extension" */
function titleFrom(s: string) {
  const t = s.replace(/[-_.#]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}

/**
 * A fingerprint of a script's own code: its file and what that imports from its package. Its
 * windows' views aren't part of it, as they run in the window and change there (see ui.ts).
 * Without `data`, the other files it imports (JSON, text) don't count.
 */
export function codeOf(file: string, data = true): string {
  const files = new Map<string, string>();
  const add = (path: string) => {
    if (files.has(path)) return;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return;
    }
    const ext = extname(path).toLowerCase();
    if (/^\.[jt]sx$/.test(ext) && !/\bdefineScript\s*\(/.test(text)) return;
    const isCode = /^\.[cm]?[jt]sx?$/.test(ext);
    if (isCode || data) files.set(path, text);
    if (!isCode) return;
    let imports: { path: string }[] = [];
    try {
      imports = new Bun.Transpiler({ loader: ext.endsWith("x") ? "tsx" : "ts" }).scanImports(text);
    } catch {} // Half-written: its text already differs.
    for (const i of imports) {
      if (!i.path.startsWith(".")) continue;
      try {
        add(Bun.resolveSync(i.path, dirname(path)));
      } catch {}
    }
  };
  add(file);
  const h = createHash("sha1");
  for (const [path, text] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) h.update(`${path}\0${text}\0`);
  return h.digest("hex");
}

/** What a package's entry exports: each defineScript, with its form and the file it's in. */
export type Described = { export: string; meta: ScriptMeta & { file?: string } }[];

export async function describe(entry: string, cwd: string, timeoutMs = 20_000): Promise<Described> {
  let scripts: Described | undefined;
  const proc = Bun.spawn([...RUN_SCRIPT, "describe", entry], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    serialization: "json",
    windowsHide: true,
    env: { ...process.env, YENAE_DESCRIBE: "1" },
    ipc(msg: any) {
      if (msg?.t === "scripts") scripts = msg.scripts;
    },
  } as any);
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [stderr] = await Promise.all([new Response(proc.stderr).text(), new Response(proc.stdout).text()]);
  const code = await proc.exited;
  clearTimeout(timer);
  if (scripts === undefined) throw new Error(stderr.trim().split("\n").slice(-6).join("\n") || `exit code ${code}`);
  return scripts;
}

/**
 * Describes a package, adding npm packages its files import but it doesn't list (a few at
 * most): a script then works without anyone running bun add.
 */
async function describeAdding(entry: string, dir: string): Promise<Described> {
  const added = new Set<string>();
  for (;;) {
    try {
      return await describe(entry, dir);
    } catch (e: any) {
      const name = missingPackage(String(e?.message ?? e));
      if (!name || added.has(name) || added.size >= 5) throw e;
      added.add(name);
      await addPackage(dir, name);
    }
  }
}

/** A version stamp for a package: any change to its files, package.json or lockfile changes it. */
export function packageStamp(dir: string) {
  let latest = 0;
  let count = 0;
  const walk = (d: string) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        count++;
        try {
          latest = Math.max(latest, statSync(p).mtimeMs);
        } catch {}
      }
    }
  };
  walk(dir);
  return `${latest}:${count}`;
}


/** A tiny concurrency limiter, so a big workspace doesn't spawn 100 processes at once. */
function limiter(n: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((r) => queue.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}
const limit = limiter(4);

const ASKS = /\bask\s*[.(]/;

/** Signs of the SDK's old API in a script's source: ask.x / show.x calls, or field builders imported from it. */
export const OLD_API_SOURCE =
  /\b(?:ask|show)\.(?:text|select|confirm|file|folder|markdown|table)\s*\(|import\s*\{[^}]*\b(?:text|secret|number|boolean|select|file|folder)\b[^}]*\}\s*from\s*["']@yenae\/script["']/;

/** Part of every cached description's key, so scripts are described again when the SDK's API changes. */
const SDK_API = "sdk2";

export async function scanWorkspace(workspace: string, store: Store): Promise<{ projects: Project[]; scripts: ScriptInfo[] }> {
  const projects = findProjects(workspace);
  const identities = new Identities(store, workspace);
  identities.name(projects);
  const scripts: ScriptInfo[] = [];
  await Promise.all(
    projects
      .filter((p) => p.entry)
      .map((project) =>
        limit(async () => {
          const entry = project.entry!;
          // Install before describing, so imports resolve.
          let installError: string | undefined;
          try {
            await ensureInstalled(project.dir);
          } catch (e: any) {
            installError = `Install failed: ${e.message}`;
          }
          const stamp = `${packageStamp(project.dir)}:${SDK_API}`;
          let described: Described;
          const cached = store.cachedMeta(entry, stamp);
          if (cached && Array.isArray(cached.meta)) described = cached.meta as Described;
          else {
            try {
              described = await describeAdding(entry, project.dir);
              store.cacheMeta(entry, stamp, described);
            } catch (e: any) {
              // The package doesn't load: one card for it, saying why.
              scripts.push({
                id: project.id,
                project: project.id,
                export: "default",
                path: entry,
                file: entry,
                name: titleFrom(basename(project.dir)),
                params: {},
                plain: false,
                asks: false,
                oldApi: String(e.message).includes(OLD_API),
                error: installError ?? e.message,
              });
              return;
            }
          }
          const found = described.map(({ export: exp, meta }) => ({
            export: exp,
            meta,
            name: meta.name || titleFrom(exp === "default" ? basename(project.dir) : exp),
            path: meta.file && existsSync(meta.file) ? meta.file : entry,
          }));
          const ids = identities.scriptIds(
            project.id,
            found.map((f) => ({ export: f.export, name: f.name, file: toPosix(relative(project.dir, f.path)) })),
          );
          for (const [i, { export: exp, meta, name, path: file }] of found.entries()) {
            let source = "";
            try {
              source = readFileSync(file, "utf8");
            } catch {}
            scripts.push({
              id: ids[i]!,
              project: project.id,
              export: exp,
              path: entry,
              file,
              name,
              description: meta.description,
              icon: typeof meta.icon === "string" ? meta.icon : undefined,
              params: meta.params ?? {},
              schedule: meta.schedule,
              plain: false,
              asks: ASKS.test(source),
              oldApi: OLD_API_SOURCE.test(source) || undefined,
            });
          }
        }),
      ),
  );
  identities.save();
  scripts.sort((a, b) => a.id.localeCompare(b.id));
  return { projects, scripts };
}
