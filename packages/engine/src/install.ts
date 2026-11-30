import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUN } from "./paths";

const inflight = new Map<string, Promise<void>>();

/**
 * Run `bun install` in a project when package.json changed since the last install,
 * or node_modules is missing. Each project is its own npm package.
 */
export function ensureInstalled(projectDir: string, log?: (line: string) => void): Promise<void> {
  const existing = inflight.get(projectDir);
  if (existing) return existing;
  const p = doInstall(projectDir, log).finally(() => inflight.delete(projectDir));
  inflight.set(projectDir, p);
  return p;
}

async function doInstall(projectDir: string, log?: (line: string) => void) {
  const pkgPath = join(projectDir, "package.json");
  if (!existsSync(pkgPath)) return;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const hasDeps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length > 0;
  if (!hasDeps) return;
  const stampPath = join(projectDir, "node_modules", ".yenae-installed");
  const want = stamp(projectDir, pkg);
  if (existsSync(stampPath) && readFileSync(stampPath, "utf8") === want) return;

  log?.("Installing packages…");
  const proc = Bun.spawn([BUN, "install"], {
    cwd: projectDir,
    // Into the app's own package cache (set by the engine), not a global one.
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
  } as any);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  if (code !== 0) throw new Error((err || out).trim().split("\n").slice(-5).join("\n") || `bun install exited ${code}`);
  // bun install may rewrite the lockfile; stamp what's on disk now.
  writeFileSync(stampPath, stamp(projectDir, pkg));
  log?.("Packages installed.");
}

/**
 * What the install depends on: package.json, the lockfile, and the files of local
 * `file:` dependencies (like the workspace's copy of the SDK), which bun copies.
 */
function stamp(projectDir: string, pkg: any): string {
  const mtime = (p: string) => (existsSync(p) ? statSync(p).mtimeMs : 0);
  const parts = [mtime(join(projectDir, "package.json")), mtime(join(projectDir, "bun.lock")), mtime(join(projectDir, "bun.lockb"))];
  for (const spec of Object.values({ ...pkg.dependencies, ...pkg.devDependencies }) as string[]) {
    if (typeof spec !== "string" || !spec.startsWith("file:")) continue;
    const dir = resolve(projectDir, spec.slice(5));
    try {
      for (const f of readdirSync(dir)) parts.push(mtime(join(dir, f)));
    } catch {}
  }
  return parts.join(":");
}

/**
 * What a package needs for script pages (React, Tailwind, and shadcn's helpers), added the
 * first time one of its scripts has a page, plus shadcn's components.json and cn() helper so
 * \`bunx shadcn add button\` works in it.
 */
export async function ensurePageDeps(dir: string, log?: (line: string) => void) {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const has = (n: string) => !!(pkg.dependencies?.[n] ?? pkg.devDependencies?.[n]);
  const add = async (names: string[], dev: boolean) => {
    const missing = names.filter((n) => !has(n));
    if (!missing.length) return;
    log?.(`Adding ${missing.join(", ")}…`);
    const proc = Bun.spawn([BUN, "add", ...(dev ? ["-d"] : []), ...missing], { cwd: dir, env: { ...process.env }, stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true } as any);
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    if ((await proc.exited) !== 0) throw new Error((err || out).trim().split("\n").slice(-5).join("\n"));
  };
  await add(["react", "react-dom", "clsx", "tailwind-merge"], false);
  await add(["tailwindcss", "bun-plugin-tailwind", "@types/react", "@types/react-dom"], true);
  const utils = join(dir, "src", "lib", "utils.ts");
  if (!existsSync(utils)) {
    mkdirSync(join(dir, "src", "lib"), { recursive: true });
    writeFileSync(utils, `import { clsx, type ClassValue } from "clsx";\nimport { twMerge } from "tailwind-merge";\n\nexport function cn(...inputs: ClassValue[]) {\n  return twMerge(clsx(inputs));\n}\n`);
  }
  const components = join(dir, "components.json");
  if (!existsSync(components))
    writeFileSync(
      components,
      JSON.stringify(
        {
          $schema: "https://ui.shadcn.com/schema.json",
          style: "new-york",
          rsc: false,
          tsx: true,
          tailwind: { config: "", css: "src/page.css", baseColor: "neutral", cssVariables: true, prefix: "" },
          aliases: { components: "@/components", utils: "@/lib/utils", ui: "@/components/ui", lib: "@/lib", hooks: "@/hooks" },
          iconLibrary: "lucide",
        },
        null,
        2,
      ) + "\n",
    );
}

/**
 * The npm package an error says is missing ("Cannot find package 'x'", "Could not resolve: \"x\""),
 * when it's a real package name (not a relative path, an alias like @/…, or a Node module).
 */
export function missingPackage(message: string): string | null {
  const m = /Cannot find (?:package|module) '([^']+)'|Could not resolve: "([^"]+)"/.exec(message);
  const spec = m?.[1] ?? m?.[2];
  if (!spec || /^(\.|\/|@\/|node:|bun:|[a-zA-Z]:)/.test(spec)) return null;
  const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!;
  return /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name) ? name : null;
}

/** Adds one npm package to a package (when a script imports one it doesn't list). */
export async function addPackage(dir: string, name: string) {
  const proc = Bun.spawn([BUN, "add", name], { cwd: dir, env: { ...process.env }, stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true } as any);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if ((await proc.exited) !== 0) throw new Error((err || out).trim().split("\n").slice(-5).join("\n"));
}
