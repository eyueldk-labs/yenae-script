import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/** Old script id -> new, from the split (empty before it, or if nothing moved). */
export function splitMoves(workspace: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(join(workspace, ".yenae", "split-packages.json"), "utf8")).moved ?? {};
  } catch {
    return {};
  }
}
