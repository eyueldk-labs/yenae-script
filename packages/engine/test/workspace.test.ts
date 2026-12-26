import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPackage, nameFromPrompt, scriptTemplate, seedExamples } from "../src/workspace";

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

test.each([
  ["Copy my Notes folder to the backup drive and keep the last 10 copies.", "Copy my Notes folder"],
  ["please make me a script that renames my photos by date", "Renames my photos by date"],
  ["Can you create a small tool to check https://www.example.com/status?x=1 every hour", "Check example.com every hour"],
  ["I want a script", "I want a script"],
  ["timer", "Timer"],
  ["Remind me to\nstretch, every hour", "Remind me to stretch"],
  ["メモを毎日バックアップする", "メモを毎日バックアップする"],
  ["  ", "New script"],
  ["...", "New script"],
])("a script is named from its prompt: %j", (prompt, name) => {
  expect(nameFromPrompt(prompt)).toBe(name);
});

test("new scripts get folders of their own, whatever the prompt", () => {
  const ws = fresh();
  expect(createPackage(ws, "Tidy downloads")).toBe("tidy-downloads");
  expect(createPackage(ws, "Tidy downloads")).toBe("tidy-downloads-2");
  expect(createPackage(ws, "メモを毎日バックアップする")).toBe("new-script");
  expect(createPackage(ws, "")).toBe("new-script-2");
  expect(readFileSync(join(ws, "new-script/src/scripts/new-script.ts"), "utf8")).toContain('name: "メモを毎日バックアップする"');
});
