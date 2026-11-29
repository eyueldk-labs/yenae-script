import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import { findProjects, findScriptFiles } from "./scan";
import { slugify } from "./workspace";

const toPosix = (p: string) => p.replace(/\\/g, "/");

/**
 * Gives every script a package of its own, once. A package that holds several scripts is
 * copied for each of them (package.json, lib/ and any other files come along, so imports
 * keep working) with just that one script in it. The old package is kept aside in
 * .yenae/before-split/. Returns old script id -> new script id.
 */
export function splitPackages(workspace: string): Record<string, string> {
  const marker = join(workspace, ".yenae", "split-packages.json");
  if (existsSync(marker)) return {};
  const moved: Record<string, string> = {};
  const taken = (slug: string) => existsSync(join(workspace, slug));

  for (const project of findProjects(workspace)) {
    const files = findScriptFiles(project);
    if (files.length < 2) continue;
    const scriptsRel = toPosix(relative(project.dir, project.scriptsDir));
    for (const file of files) {
      const rel = toPosix(relative(project.scriptsDir, file));
      const base = slugify(basename(file, extname(file))) || "script";
      let slug = base;
      for (let n = 2; taken(slug); n++) slug = `${base}-${n}`;
      const dest = join(workspace, slug);
      // Everything but node_modules and the other scripts.
      cpSync(project.dir, dest, {
        recursive: true,
        filter: (src) => {
          const r = toPosix(relative(project.dir, src));
          if (r === "node_modules" || r.startsWith("node_modules/")) return false;
          if (r === scriptsRel || !r.startsWith(scriptsRel + "/")) return true;
          const inScripts = r.slice(scriptsRel.length + 1);
          // Keep the folders leading to this script, and shared folders like lib/ inside scripts/.
          return rel === inScripts || rel.startsWith(inScripts + "/") || !files.some((f) => toPosix(relative(project.scriptsDir, f)) === inScripts);
        },
      });
      const pkgPath = join(dest, "package.json");
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        pkg.name = slug;
        // The new package sits at the top of the scripts folder, wherever the old one was.
        if (pkg.dependencies?.["yenae-script"]?.startsWith("file:")) pkg.dependencies["yenae-script"] = "file:../.yenae/sdk";
        writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
      } catch {}
      moved[toPosix(relative(workspace, file))] = toPosix(join(slug, scriptsRel, rel));
    }
    const aside = join(workspace, ".yenae", "before-split", toPosix(relative(workspace, project.dir)).replace(/\//g, "__"));
    mkdirSync(dirname(aside), { recursive: true });
    try {
      renameSync(project.dir, existsSync(aside) ? `${aside}-${Date.now()}` : aside);
    } catch {
      // Something holds a file there (Windows): take just the scripts out, so none shows twice.
      for (const f of files) rmSync(f, { force: true });
    }
  }

  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), moved }, null, 2) + "\n");
  return moved;
}


const PACKAGE_FILES = new Set(["package.json", "tsconfig.json", "bun.lock", "bun.lockb", "package-lock.json", "node_modules", ".gitignore", "scripts"]);

/**
 * Turns packages that are just one script into a single file in the scripts folder, once:
 * the file imports @yenae/script, and its packages by version ("zod@^4.1.0"), so no
 * package.json or node_modules is needed. Packages with shared code, data or anything else
 * stay as they are. The old folder is kept in .yenae/before-single/. Returns old id -> new id.
 */
export function packagesToFiles(workspace: string): Record<string, string> {
  const marker = join(workspace, ".yenae", "single-files.json");
  if (existsSync(marker)) return {};
  const moved: Record<string, string> = {};
  for (const project of findProjects(workspace)) {
    const files = findScriptFiles(project);
    if (files.length !== 1) continue;
    const file = files[0]!;
    try {
      if (readdirSync(project.dir).some((n) => !PACKAGE_FILES.has(n))) continue;
      if (toPosix(relative(project.dir, project.scriptsDir)) !== "scripts") continue;
      // Nothing in scripts/ but the script (and the folders leading to it).
      const inScripts = readdirSync(project.scriptsDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
      if (inScripts.length !== 1) continue;
      const pkg = JSON.parse(readFileSync(join(project.dir, "package.json"), "utf8"));
      const deps: Record<string, string> = { ...pkg.dependencies };
      delete deps["yenae-script"];
      delete deps["@yenae/script"];
      if (Object.values(deps).some((v) => typeof v !== "string" || /^(file|link|workspace|git|github|https?):/.test(v))) continue;
      let source = readFileSync(file, "utf8");
      // A package's sub-path ("lodash/fp") can't carry a version: keep those as packages.
      if (Object.keys(deps).some((d) => new RegExp(`["']${d.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}/`).test(source))) continue;
      source = source.replace(/(["'])yenae-script\1/g, '"@yenae/script"');
      for (const [d, v] of Object.entries(deps)) {
        const name = d.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
        source = source.replace(new RegExp(`(from\\s+|import\\s*\\(\\s*|require\\s*\\(\\s*|import\\s+)(["'])${name}\\2`, "g"), (_m, pre, q) => `${pre}${q}${d}@${v}${q}`);
      }
      const base = slugify(basename(project.dir)) || slugify(basename(file, extname(file))) || "script";
      let name = `${base}${extname(file)}`;
      for (let n = 2; existsSync(join(workspace, name)); n++) name = `${base}-${n}${extname(file)}`;
      writeFileSync(join(workspace, name), source);
      const aside = join(workspace, ".yenae", "before-single", toPosix(relative(workspace, project.dir)).replace(/\//g, "__"));
      mkdirSync(dirname(aside), { recursive: true });
      try {
        renameSync(project.dir, existsSync(aside) ? `${aside}-${Date.now()}` : aside);
      } catch {
        rmSync(file, { force: true }); // a file is held open: at least it won't show twice
      }
      moved[toPosix(relative(workspace, file))] = name;
    } catch {}
  }
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), moved }, null, 2) + "\n");
  return moved;
}

/** Every script move so far (split, then single files), oldest id -> where it is now. */
export function allMoves(workspace: string): Record<string, string> {
  const read = (f: string): Record<string, string> => {
    try {
      return JSON.parse(readFileSync(join(workspace, ".yenae", f), "utf8")).moved ?? {};
    } catch {
      return {};
    }
  };
  const split = read("split-packages.json");
  const single = read("single-files.json");
  const out: Record<string, string> = { ...single };
  for (const [from, to] of Object.entries(split)) out[from] = single[to] ?? to;
  return out;
}
