/**
 * Type checks every part of the repo at once (or just the ones named):
 *
 *   bun scripts/typecheck.ts [apps/desktop …]
 *
 * tsrs, the Rust port of TypeScript, checks first. Where it finds an error or can't run,
 * TypeScript's own checker (tsc, written in Go) checks that part again and has the last word.
 */
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const parts = process.argv.length > 2 ? process.argv.slice(2) : ["packages/sdk", "packages/engine", "apps/desktop", "scripts"];

async function check(tool: "tsrs" | "tsc", part: string) {
  const bin = tool === "tsrs" ? "tsrs/bin/tsrs" : "typescript/bin/tsc";
  const proc = Bun.spawn([process.execPath, join(root, "node_modules", bin), "--noEmit", "-p", join(root, part)], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, said: (out + err).trim() };
}

const results = await Promise.all(
  parts.map(async (part) => {
    const first = await check("tsrs", part);
    if (first.ok) return true;
    const last = await check("tsc", part);
    if (last.ok) console.warn(`${part}: tsc finds nothing wrong, but tsrs said:\n${first.said}`);
    else console.error(last.said);
    return last.ok;
  }),
);
if (results.includes(false)) process.exit(1);
console.log(`Types are fine: ${parts.join(", ")}`);
