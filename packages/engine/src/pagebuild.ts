/**
 * Builds a script's page for its window: `bun pagebuild.js <entry> <export> <outdir>`, run
 * in the script's package (so React, Tailwind and the rest come from that package).
 *
 * The page's render function lives in the same file as the script's run(), so the bundle
 * swaps Node and Bun modules (fs, path, …) for harmless stand-ins: they're only used by run().
 */
import { builtinModules } from "node:module";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const [entry, exp, outdir] = process.argv.slice(2) as [string, string, string];
mkdirSync(outdir, { recursive: true });
const pkg = process.cwd();
const rel = (p: string) => {
  const r = relative(outdir, p).split("\\").join("/");
  return r.startsWith(".") ? r : `./${r}`;
};

// The package's stylesheet (shadcn's globals): the first time, Tailwind with a theme that
// matches the app, light and dark, written to src/page.css so it can be edited.
let own = ["src/page.css", "src/globals.css", "src/styles.css", "src/index.css"].map((f) => join(pkg, f)).find(existsSync);
if (!own) {
  own = join(pkg, "src", "page.css");
  writeFileSync(
    own,
    `@import "tailwindcss";
@custom-variant dark (&:is(.dark *));
:root {
  --background: #ffffff; --foreground: #1c1f1b; --card: #ffffff; --card-foreground: #1c1f1b;
  --popover: #ffffff; --popover-foreground: #1c1f1b; --primary: #4352b8; --primary-foreground: #ffffff;
  --secondary: #f3f4ef; --secondary-foreground: #1c1f1b; --muted: #f3f4ef; --muted-foreground: #5c6159;
  --accent: #ececea; --accent-foreground: #1c1f1b; --destructive: #b42318; --border: #e2e4dd;
  --input: #e2e4dd; --ring: #4352b8; --radius: 0.6rem;
}
.dark {
  --background: #1a1d1a; --foreground: #e8eae4; --card: #20241f; --card-foreground: #e8eae4;
  --popover: #20241f; --popover-foreground: #e8eae4; --primary: #6267e6; --primary-foreground: #ffffff;
  --secondary: #2b2b29; --secondary-foreground: #e8eae4; --muted: #2b2b29; --muted-foreground: #a2a79e;
  --accent: #2b2b29; --accent-foreground: #e8eae4; --destructive: #f97066; --border: #2f342e;
  --input: #2f342e; --ring: #8c93f2;
}
@theme inline {
  --color-background: var(--background); --color-foreground: var(--foreground);
  --color-card: var(--card); --color-card-foreground: var(--card-foreground);
  --color-popover: var(--popover); --color-popover-foreground: var(--popover-foreground);
  --color-primary: var(--primary); --color-primary-foreground: var(--primary-foreground);
  --color-secondary: var(--secondary); --color-secondary-foreground: var(--secondary-foreground);
  --color-muted: var(--muted); --color-muted-foreground: var(--muted-foreground);
  --color-accent: var(--accent); --color-accent-foreground: var(--accent-foreground);
  --color-destructive: var(--destructive); --color-border: var(--border);
  --color-input: var(--input); --color-ring: var(--ring);
  --radius-sm: calc(var(--radius) - 4px); --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius); --radius-xl: calc(var(--radius) + 4px);
}
@layer base {
  * { @apply border-border; }
  body { @apply bg-background text-foreground; font-family: system-ui, "Segoe UI", sans-serif; margin: 0; }
}
`,
  );
}
writeFileSync(join(outdir, "_page.css"), `@import "${rel(own)}";\n@source "${rel(join(pkg, "src"))}";\n`);

writeFileSync(
  join(outdir, "_shim.ts"),
  `// Script files may read process.* at the top; in the page there's no Node.
(globalThis as any).process ??= { env: { NODE_ENV: "production" }, argv: [], platform: "browser", cwd: () => "/" };
`,
);

writeFileSync(
  join(outdir, "_entry.tsx"),
  `import "./_shim";
import "./_page.css";
import * as mod from "${rel(entry)}";
import { createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

const q = new URLSearchParams(location.search);
const token = q.get("token") ?? "";
const script = q.get("script")!;
const def: any = (mod as any)[${JSON.stringify(exp)}];
const auth = { authorization: "Bearer " + token };

// Light or dark, following the system (shadcn's .dark class).
const dark = matchMedia("(prefers-color-scheme: dark)");
const theme = () => document.documentElement.classList.toggle("dark", dark.matches);
theme();
dark.addEventListener("change", theme);

async function call(action: string, data?: unknown) {
  const r = await fetch("/api/page/action", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ script, name: action, data }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.value;
}

function Page() {
  const [state, setState] = useState<unknown>(undefined);
  useEffect(() => {
    fetch("/api/page/state?script=" + encodeURIComponent(script), { headers: auth }).then((r) => r.json()).then((j) => j.state !== undefined && setState(j.state)).catch(() => {});
    let ws: WebSocket | undefined;
    let stop = false;
    const connect = () => {
      ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws?token=" + encodeURIComponent(token));
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.type === "page" && m.script === script) setState(m.state);
      };
      ws.onclose = () => !stop && setTimeout(connect, 1000);
    };
    connect();
    return () => {
      stop = true;
      ws?.close();
    };
  }, []);
  return def.render({ state, call });
}

createRoot(document.getElementById("root")!).render(createElement(Page));
`,
);

// Node and Bun modules become stand-ins in the browser (only run() uses them).
const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const stub = {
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

const tailwind = (await import(Bun.resolveSync("bun-plugin-tailwind", pkg))).default;
const result = await Bun.build({
  entrypoints: [join(outdir, "_entry.tsx")],
  outdir,
  target: "browser",
  minify: true,
  naming: "[name].[ext]",
  plugins: [stub, tailwind],
  define: { "process.env.NODE_ENV": '"production"' },
});
if (!result.success) {
  console.error(result.logs.map((l) => String(l)).join("\n"));
  process.exit(1);
}
writeFileSync(
  join(outdir, "index.html"),
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="_entry.css"></head><body><div id="root"></div><script type="module" src="_entry.js"></script></body></html>\n`,
);
