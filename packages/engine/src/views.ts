/**
 * Script windows' files: the shared runtime (React, the view helpers and components) and
 * each view, built into its package's dist/ui/ folder. The app's shell serves them to the
 * window from disk (its own `yenae` scheme), so nothing here is a server.
 *
 * The runtime is built once (by prepare.ts for the app, on first use in development) and
 * every view only bundles its own code: React and friends come from the runtime through an
 * import map, so a package with a view installs nothing and builds in milliseconds.
 */
import { builtinModules } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { compile } from "tailwindcss";
import tailwindIndex from "tailwindcss/index.css" with { type: "text" };
import { addPackage, missingPackage } from "./install";

/** Bare imports a view shares with the runtime: specifier -> file in the runtime folder. */
export const RUNTIME_MODULES: Record<string, string> = {
  react: "react.js",
  "react/jsx-runtime": "jsx-runtime.js",
  "react/jsx-dev-runtime": "jsx-dev-runtime.js",
  "react-dom": "react-dom.js",
  "react-dom/client": "react-dom-client.js",
  "@yenae/script/view": "view.js",
};

/** Where the shell serves the runtime from, in every script window. */
export const RUNTIME_URL = "/_runtime/";

/** The SDK's folder (its view.tsx and theme.css): bundled next to the engine, or the source in development. */
function sdkDir() {
  for (const d of [join(import.meta.dir, "sdk"), join(import.meta.dir, "..", "..", "sdk", "src")]) if (existsSync(join(d, "view.tsx"))) return d;
  throw new Error("The SDK's view files are missing.");
}

/**
 * Builds the runtime into `outdir`: one file per shared module, with React itself in a
 * shared chunk so every module (and every view) uses the same copy.
 */
export async function buildRuntime(outdir: string, from = sdkDir()) {
  rmSync(outdir, { recursive: true, force: true });
  const shims = join(outdir, "_src");
  mkdirSync(shims, { recursive: true });
  const shim = (file: string, spec: string, extra = "") => {
    const path = Bun.resolveSync(spec, from);
    const keys = Object.keys(require(path)).filter((k) => k !== "default" && /^[A-Za-z_$][\w$]*$/.test(k));
    writeFileSync(
      join(shims, file),
      `import M from ${JSON.stringify(path)};\nexport default M;\nexport const { ${keys.join(", ")} } = M;\n${extra}`,
    );
  };
  shim("react.js", "react");
  shim("jsx-runtime.js", "react/jsx-runtime");
  // Bun may compile a view with the development JSX runtime, which React's production build leaves empty.
  writeFileSync(join(shims, "jsx-dev-runtime.js"), `export { Fragment } from "./jsx-runtime.js";\nimport { jsx, jsxs } from "./jsx-runtime.js";\nexport const jsxDEV = (type, props, key, isStatic) => (isStatic ? jsxs : jsx)(type, props, key);\n`);
  shim("react-dom.js", "react-dom");
  shim("react-dom-client.js", "react-dom/client");
  writeFileSync(join(shims, "view.js"), `export * from ${JSON.stringify(join(from, "view.tsx"))};\n`);

  const result = await Bun.build({
    entrypoints: Object.values(RUNTIME_MODULES).map((f) => join(shims, f)),
    outdir,
    target: "browser",
    format: "esm",
    splitting: true,
    minify: true,
    naming: { entry: "[name].[ext]", chunk: "chunk-[hash].[ext]" },
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!result.success) throw new Error(result.logs.map(String).join("\n"));
  writeFileSync(join(outdir, "theme.css"), readFileSync(join(from, "theme.css"), "utf8"));
  rmSync(shims, { recursive: true, force: true });
  writeFileSync(join(outdir, "version.txt"), runtimeVersion(from));
}

/** Changes whenever the runtime's sources do, so views built against an older one are rebuilt. */
function runtimeVersion(from: string) {
  const h = createHash("sha256");
  for (const f of ["view.tsx", "theme.css"]) h.update(readFileSync(join(from, f)));
  h.update(String(require(Bun.resolveSync("react/package.json", from)).version));
  return h.digest("hex").slice(0, 16);
}

const devRuntimes = new Map<string, Promise<string>>();

/**
 * The runtime's folder: bundled with the app, or built into the data folder in development
 * (again when the SDK's view files change).
 */
export function runtimeDir(dataDir: string): Promise<string> {
  const bundled = join(import.meta.dir, "view-runtime");
  if (existsSync(join(bundled, "view.js"))) return Promise.resolve(bundled);
  let runtime = devRuntimes.get(dataDir);
  if (!runtime) {
    runtime = (async () => {
      const dir = join(dataDir, "view-runtime");
      const want = runtimeVersion(sdkDir());
      const have = existsSync(join(dir, "version.txt")) ? readFileSync(join(dir, "version.txt"), "utf8") : "";
      if (have !== want) await buildRuntime(dir);
      return dir;
    })();
    runtime.catch(() => devRuntimes.delete(dataDir));
    devRuntimes.set(dataDir, runtime);
  }
  return runtime;
}

/** A built window: the folder the shell serves it from, and extra files mapped in by name. */
export interface BuiltView {
  dir: string;
  entry: string;
  files: Record<string, string>;
  /** Changes with what the window shows: its code, then its styles. */
  version: { code: string; styles: string };
}

const building = new Map<string, Promise<BuiltView>>();

const hash = (parts: (string | Uint8Array)[]) => parts.reduce((h, p) => h.update(p).update("\0"), createHash("sha1")).digest("hex");

/** The event that tells an open window its files were built anew (see view.tsx). */
export const UPDATE_EVENT = "yenae:update";
/** From a window that couldn't show its new version. */
export const UPDATE_FAILED_EVENT = "yenae:update-failed";

/**
 * Builds a view (a .tsx/.jsx file with a default-exported component) or an HTML file and its
 * styles into `<package>/dist/ui/`, unless nothing changed since the last build. Open windows
 * show these files, so a build that fails leaves the last one as it is.
 */
export function buildView(file: string, pkgDir: string, runtime: string, exportName = "default"): Promise<BuiltView> {
  if (!/^[A-Za-z_$][\w$]*$/.test(exportName)) throw new Error(`Not a component name: ${exportName}`);
  const key = exportName === "default" ? resolve(file) : `${resolve(file)}#${exportName}`;
  const running = building.get(key);
  if (running) return running;
  const p = (async () => {
    if (!existsSync(file)) throw new Error(`The window's file isn't there: ${relative(pkgDir, file) || file}`);
    const html = /\.html?$/i.test(file);
    const slug = `${basename(file).replace(/\.[^.]+$/, "").replace(/[^\w-]/g, "_")}${exportName === "default" ? "" : `-${exportName}`}-${createHash("sha1").update(key).digest("hex").slice(0, 8)}`;
    const outdir = join(pkgDir, "dist", "ui", slug);
    const sources = sourceFiles(pkgDir, file);
    const stamp = JSON.stringify({ format: 2, runtime: readFileSync(join(runtime, "version.txt"), "utf8"), sources: sources.map((f) => [f, statSync(f).mtimeMs, statSync(f).size]) });
    const built = join(outdir, ".built");
    const done = (version: BuiltView["version"]): BuiltView =>
      html
        ? { dir: dirname(file), entry: basename(file), files: { "_theme.css": join(outdir, "_theme.css"), [basename(file)]: join(outdir, "page.html") }, version }
        : { dir: outdir, entry: "index.html", files: {}, version };
    if (existsSync(built)) {
      const last = JSON.parse(readFileSync(built, "utf8"));
      if (last.stamp === stamp) return done(last.version);
    }

    mkdirSync(outdir, { recursive: true });
    const files: Record<string, string | Uint8Array> = html ? { "page.html": readFileSync(file, "utf8") + RELOAD } : { "_entry.css": "", ...(await bundle(file, pkgDir, outdir, exportName)), "index.html": INDEX_HTML };
    const styles = [await themeCss(runtime, [...sources, join(runtime, "view.js")])];
    const code = html ? sources.filter((f) => /\.(html?|css|m?js)$/i.test(f)).map((f) => readFileSync(f)) : Object.entries(files).flatMap(([name, body]) => (name === "_entry.css" ? [] : [name, body]));
    if (!html) styles.push(String(files["_entry.css"]));
    files["_theme.css"] = styles[0]!;
    rmSync(built, { force: true });
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(outdir, name)), { recursive: true });
      writeFileSync(join(outdir, name), body);
    }
    const version = { code: hash(code), styles: hash(styles) };
    writeFileSync(built, JSON.stringify({ stamp, version }));
    return done(version);
  })().finally(() => building.delete(key));
  building.set(key, p);
  return p;
}

/** Bundles the view with its package's own imports; shared modules stay imports of the runtime. */
async function bundle(file: string, pkgDir: string, outdir: string, exportName: string): Promise<Record<string, string | Uint8Array>> {
  const entry = join(outdir, "_entry.tsx");
  writeFileSync(entry, `import { ${exportName === "default" ? "default" : exportName} as View } from ${JSON.stringify(resolve(file))};\nimport { mount } from "@yenae/script/view";\nmount(View);\n`);
  try {
    // Packages the view imports but its package doesn't list are added (a few at most).
    for (const added = new Set<string>(); ; ) {
      const result = await Bun.build({
        entrypoints: [entry],
        target: "browser",
        format: "esm",
        minify: true,
        naming: "[name].[ext]",
        external: Object.keys(RUNTIME_MODULES),
        plugins: [nodeStandIns],
        define: { "process.env.NODE_ENV": '"production"' },
        root: pkgDir,
      } as any).catch((e: any) => ({ success: false as const, logs: e?.errors?.length ? e.errors : [e?.message ?? String(e)] }));
      if (result.success) {
        const files: Record<string, Uint8Array> = {};
        for (const o of result.outputs) files[o.path.replace(/\\/g, "/").replace(/^(\.?\/)+/, "")] = new Uint8Array(await o.arrayBuffer());
        return files;
      }
      const msg = result.logs.map(String).join("\n").trim() || "The window's view didn't build.";
      const name = missingPackage(msg);
      if (!name || added.has(name) || added.size >= 5) throw new Error(msg);
      added.add(name);
      await addPackage(pkgDir, name);
    }
  } finally {
    rmSync(entry, { force: true });
  }
}

/** Node and Bun modules become harmless stand-ins: a view runs in the window, not in Bun. */
const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const nodeStandIns = {
  name: "node-stand-ins",
  setup(build: any) {
    build.onResolve({ filter: /^(node:|bun(:|$))/ }, (args: any) => ({ path: args.path, namespace: "stand-in" }));
    build.onResolve({ filter: /^[a-z_]+(\/[a-z_]+)?$/ }, (args: any) => (builtins.has(args.path) ? { path: args.path, namespace: "stand-in" } : undefined));
    build.onLoad({ filter: /.*/, namespace: "stand-in" }, () => ({
      contents: "const f = new Proxy(function () {}, { get: (_t, k) => (k === '__esModule' ? false : f), apply: () => f, construct: () => f }); module.exports = f;",
      loader: "js",
    }));
  },
};

/** The package's source files a view's styles can come from (and whose changes rebuild it). */
function sourceFiles(pkgDir: string, file: string): string[] {
  const out = new Set<string>([resolve(file)]);
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "dist") continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (/\.(tsx|jsx|ts|js|mjs|html?|css)$/i.test(e.name)) out.add(p);
    }
  };
  walk(join(pkgDir, "src"), 0);
  walk(dirname(file), 5);
  return [...out].sort();
}

/** Tailwind (with the app's theme) for every class name the view's sources and the runtime use. */
async function themeCss(runtime: string, files: string[]) {
  const theme = readFileSync(join(runtime, "theme.css"), "utf8");
  const compiler = await compile(theme, {
    base: runtime,
    loadStylesheet: async (id: string, base: string) => {
      if (id === "tailwindcss" || id === "tailwindcss/index.css") return { path: "tailwindcss/index.css", base, content: tailwindIndex };
      throw new Error(`The theme can't import "${id}".`);
    },
  } as any);
  const candidates = new Set<string>();
  for (const f of files) {
    if (extname(f) === ".css") continue;
    let text = "";
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const token of text.split(/[\s"'`{}();,=<>\\]+/)) if (token && token.length < 200) candidates.add(token);
  }
  return compiler.build([...candidates]);
}

/** The end of an HTML window's page: it loads again when its files change. */
const RELOAD = `\n<script>window.yenae && window.yenae.on("${UPDATE_EVENT}", () => location.reload());</script>\n`;

/**
 * The view's page: the import map to the runtime, the theme (unless the window turns it off),
 * the view. The runtime comes first by itself, so it can bring an update to a view that failed to load.
 */
const INDEX_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<script type="importmap">${JSON.stringify({ imports: Object.fromEntries(Object.entries(RUNTIME_MODULES).map(([spec, f]) => [spec, RUNTIME_URL + f])) })}</script>
<script>if ((window.__YENAE_INIT__ || {}).theme !== false) document.write('<link rel="stylesheet" href="_theme.css">');</script>
<link rel="stylesheet" href="_entry.css">
</head>
<body><div id="root"></div><script type="module">import "@yenae/script/view";</script><script type="module" src="_entry.js"></script></body>
</html>
`;
