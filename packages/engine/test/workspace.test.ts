import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedExamples } from "../src/workspace";
import { splitMoves, splitPackages } from "../src/split";

const dirs: string[] = [];
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), "yenae-ws-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
});

test("a new scripts folder gets the examples once", () => {
  const ws = fresh();
  seedExamples(ws);
  // Each in a package of its own.
  expect(existsSync(join(ws, "say-hello/scripts/say-hello.ts"))).toBe(true);
  expect(existsSync(join(ws, "biggest-files/scripts/biggest-files.ts"))).toBe(true);
  // Deleted examples stay deleted.
  rmSync(join(ws, "say-hello"), { recursive: true });
  seedExamples(ws);
  expect(existsSync(join(ws, "say-hello"))).toBe(false);
});

test("a package with several scripts becomes one package per script, once", () => {
  const ws = fresh();
  const p = join(ws, "tools");
  mkdirSync(join(p, "scripts/backups"), { recursive: true });
  mkdirSync(join(p, "lib"), { recursive: true });
  mkdirSync(join(p, "node_modules/x"), { recursive: true });
  writeFileSync(join(p, "package.json"), JSON.stringify({ name: "tools", dependencies: { zod: "^4" } }));
  writeFileSync(join(p, "lib/util.ts"), "export const x = 1;");
  writeFileSync(join(p, "scripts/a.ts"), 'import { x } from "../lib/util"; console.log(x);');
  writeFileSync(join(p, "scripts/backups/nightly.ts"), 'import { x } from "../../lib/util"; console.log(x);');
  writeFileSync(join(p, "scripts/data.json"), "{}");
  mkdirSync(join(ws, "solo/scripts"), { recursive: true });
  writeFileSync(join(ws, "solo/package.json"), "{}");
  writeFileSync(join(ws, "solo/scripts/only.ts"), "");

  const moved = splitPackages(ws);
  expect(moved).toEqual({ "tools/scripts/a.ts": "a/scripts/a.ts", "tools/scripts/backups/nightly.ts": "nightly/scripts/backups/nightly.ts" });
  // Each new package has the shared code, data and deps, but only its own script and no node_modules.
  expect(existsSync(join(ws, "a/lib/util.ts"))).toBe(true);
  expect(existsSync(join(ws, "a/scripts/data.json"))).toBe(true);
  expect(existsSync(join(ws, "a/scripts/backups/nightly.ts"))).toBe(false);
  expect(existsSync(join(ws, "nightly/scripts/a.ts"))).toBe(false);
  expect(existsSync(join(ws, "a/node_modules"))).toBe(false);
  expect(JSON.parse(readFileSync(join(ws, "nightly/package.json"), "utf8"))).toEqual({ name: "nightly", dependencies: { zod: "^4" } });
  // The old package is kept aside; a single-script package is left alone.
  expect(existsSync(join(ws, "tools"))).toBe(false);
  expect(existsSync(join(ws, ".yenae/before-split/tools/scripts/a.ts"))).toBe(true);
  expect(existsSync(join(ws, "solo/scripts/only.ts"))).toBe(true);
  // Only once.
  expect(splitPackages(ws)).toEqual({});
  expect(splitMoves(ws)["tools/scripts/a.ts"]).toBe("a/scripts/a.ts");
});
