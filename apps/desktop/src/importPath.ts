const EXTS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs", ".json", ".css"];

/** "src/a/../b/./c" -> "src/b/c"; null when it climbs out of the package. */
function normalize(path: string): string | null {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

/**
 * The package file an import in `from` points to, the way Bun finds it: "./page" in
 * src/index.ts -> src/page.tsx. Handles ".js" written for a ".ts" file, folder index files
 * and the "@/" shortcut for src/. Null for npm packages and anything not in `files`.
 */
export function resolveImport(from: string, spec: string, files: ReadonlySet<string>): string | null {
  let base: string | null;
  if (spec.startsWith("./") || spec.startsWith("../")) base = normalize(`${from.split("/").slice(0, -1).join("/")}/${spec}`);
  else if (spec.startsWith("@/")) base = normalize(`src/${spec.slice(2)}`);
  else return null;
  if (base === null) return null;
  const tries = [base, ...EXTS.map((e) => base + e)];
  const js = /\.([mc]?)jsx?$/.exec(base);
  if (js) tries.push(...[".ts", ".tsx"].map((e) => base!.slice(0, -js[0].length) + e.replace("ts", `${js[1]}ts`)));
  tries.push(...EXTS.map((e) => `${base}/index${e}`));
  return tries.find((p) => files.has(p)) ?? null;
}
