import { readFileSync, readdirSync, renameSync, rmdirSync, statSync, writeFileSync, mkdirSync, openSync, readSync, closeSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { toPosix } from "./paths";

/** Folders and files a person never needs to see in a package: installs, builds, lockfiles, dotfiles. */
const HIDDEN_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage"]);
const HIDDEN_FILES = new Set(["bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"]);
const MAX_FILES = 2000;
/** Bigger files aren't opened in the editor. */
const MAX_BYTES = 1_000_000;

export interface PackageFile {
  /** Package-relative, with forward slashes: "src/page.tsx". */
  path: string;
  size: number;
}

/** The files of a package, sorted folder by folder, without the noise (see HIDDEN_*). */
export function listPackageFiles(dir: string): PackageFile[] {
  const out: PackageFile[] = [];
  const walk = (abs: string) => {
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_FILES) return;
      if (e.name.startsWith(".")) continue;
      const p = join(abs, e.name);
      if (e.isDirectory()) {
        if (!HIDDEN_DIRS.has(e.name)) walk(p);
      } else if (e.isFile() && !HIDDEN_FILES.has(e.name)) {
        let size = 0;
        try {
          size = statSync(p).size;
        } catch {}
        out.push({ path: toPosix(relative(dir, p)), size });
      }
    }
  };
  walk(dir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** A package-relative path made absolute, refusing anything outside the package. */
export function insidePackage(dir: string, rel: string): string {
  const abs = resolve(dir, rel);
  const r = relative(dir, abs);
  if (!r || r.startsWith("..") || isAbsolute(r)) throw new Error(`Not a file in this package: ${rel}`);
  return abs;
}

/** A file's text, or why it can't be shown (too big, or not text). */
export function readPackageFile(dir: string, rel: string): { text: string } | { text: null; reason: string } {
  const abs = insidePackage(dir, rel);
  const st = statSync(abs);
  if (!st.isFile()) throw new Error(`Not a file: ${rel}`);
  if (st.size > MAX_BYTES) return { text: null, reason: "This file is too big to show here." };
  const head = Buffer.alloc(Math.min(st.size, 8192));
  const fd = openSync(abs, "r");
  try {
    readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  if (head.includes(0)) return { text: null, reason: "This file isn't text, so it can't be shown here." };
  return { text: readFileSync(abs, "utf8") };
}

/** Saves over a file that is already in the package (it doesn't make new ones). */
export function writePackageFile(dir: string, rel: string, text: string) {
  const abs = insidePackage(dir, rel);
  if (!statSync(abs).isFile()) throw new Error(`Not a file: ${rel}`);
  writeFileSync(abs, text);
}

/** How long a move waits for what holds a file: a script that was just stopped, or a virus scan. */
const MOVE_TIMEOUT = 5000;

const isBusy = (e: unknown) => ["EBUSY", "EPERM", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "");

/** Moves a file or folder, also a folder that a running program was started in (see moveContents). */
export async function move(from: string, to: string) {
  for (const end = Date.now() + MOVE_TIMEOUT; ; await Bun.sleep(200)) {
    try {
      return renameSync(from, to);
    } catch (e) {
      if (!isBusy(e)) throw e;
    }
    try {
      if (statSync(from).isDirectory()) return moveContents(from, to);
    } catch (e) {
      if (!isBusy(e)) throw e;
    }
    if (Date.now() > end) throw new Error(`Another program is using "${basename(from)}". Close it, then try again.`);
  }
}

/**
 * Windows doesn't move a folder that a running program was started in, but does move what is
 * in it. The empty folder may have to stay until that program ends. All of it moves, or none.
 */
function moveContents(from: string, to: string) {
  mkdirSync(to, { recursive: true });
  const moved: string[] = [];
  try {
    for (const name of readdirSync(from)) {
      renameSync(join(from, name), join(to, name));
      moved.push(name);
    }
  } catch (e) {
    for (const name of moved) renameSync(join(to, name), join(from, name));
    throw e;
  }
  removeIfEmpty(from);
}

export function removeIfEmpty(dir: string) {
  try {
    rmdirSync(dir);
  } catch {} // Not there, not empty, or still in use.
}
