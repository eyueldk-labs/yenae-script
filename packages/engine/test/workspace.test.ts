import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptTemplate, seedExamples } from "../src/workspace";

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
  // One package, its entry exporting both.
  expect(existsSync(join(ws, "examples/src/scripts/say-hello.ts"))).toBe(true);
  expect(existsSync(join(ws, "examples/src/scripts/biggest-files.ts"))).toBe(true);
  expect(readFileSync(join(ws, "examples/src/index.ts"), "utf8")).toContain('export { default as sayHello } from "./scripts/say-hello";');
  // Deleted examples stay deleted.
  rmSync(join(ws, "examples"), { recursive: true });
  seedExamples(ws);
  expect(existsSync(join(ws, "examples"))).toBe(false);
});



test("a new script's starter has no example field to leave behind", () => {
  const body = scriptTemplate("Tidy", "Tidies");
  expect(body).not.toContain("params");
  expect(body).not.toContain("message");
});
