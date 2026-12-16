import { describe, expect, test } from "bun:test";
import { coerceParams, defineScript, text } from "@yenae/script";
import { join, resolve } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { Store } from "../src/db";
import { insideWorkspace, parseEvery } from "../src/paths";

describe("parseEvery", () => {
  test("reads common intervals", () => {
    expect(parseEvery("30s")).toBe(30_000);
    expect(parseEvery("10m")).toBe(600_000);
    expect(parseEvery("10")).toBe(600_000);
    expect(parseEvery("2h")).toBe(7_200_000);
    expect(parseEvery("1d")).toBe(86_400_000);
  });
  test("rejects nonsense and tiny intervals", () => {
    expect(() => parseEvery("soon")).toThrow();
    expect(() => parseEvery("5s")).toThrow();
  });
});

test("insideWorkspace refuses escapes", () => {
  // resolve() gives the platform's form: /ws/a/b.ts here, D:\\ws\\a\\b.ts on Windows.
  expect(insideWorkspace("/ws", "a/b.ts")).toBe(resolve("/ws/a/b.ts"));
  expect(() => insideWorkspace("/ws", "../etc/passwd")).toThrow();
});

describe("params", () => {
  const s = defineScript({
    name: "t",
    params: { a: {}, n: { type: "number", default: 3 }, b: { type: "boolean" }, c: { type: "select", options: ["x", "y"], default: "y" }, o: { optional: true } },
    run: () => {},
  });
  test("metadata is plain data", () => {
    expect(JSON.parse(JSON.stringify(s.meta.params)).n).toEqual({ kind: "number", default: 3 });
  });
  test("coerce fills defaults and converts types", () => {
    expect(coerceParams(s.meta.params, { a: "hi", n: "7", b: "true" })).toEqual({ a: "hi", n: 7, b: true, c: "y" });
  });
  test("coerce reports missing required values", () => {
    expect(() => coerceParams(s.meta.params, {})).toThrow(/Missing value for "a"/);
  });
  test("the old field builders and page say how to update", () => {
    expect(() => text()).toThrow(/old Yenae Script API.*AGENTS\.md/s);
    expect(() => defineScript({ name: "x", page: () => null, run() {} } as any)).toThrow(/old Yenae Script API/);
  });
});

test("a missing npm package is recognised in Bun's errors, but not paths, aliases or Node modules", async () => {
  const { missingPackage } = await import("../src/install");
  expect(missingPackage("ResolveMessage: Cannot find package 'class-variance-authority' imported from /x/button.tsx")).toBe("class-variance-authority");
  expect(missingPackage('error: Could not resolve: "@radix-ui/react-slot/dist"')).toBe("@radix-ui/react-slot");
  expect(missingPackage("Cannot find module 'lodash/fp' from 'a.ts'")).toBe("lodash");
  expect(missingPackage("Cannot find module './lib/x' from 'a.ts'")).toBeNull();
  expect(missingPackage("Cannot find module '@/components/ui/button'")).toBeNull();
  expect(missingPackage("Cannot find module 'node:fs'")).toBeNull();
});

test("groups saved by older versions are dropped; other saved values stay", () => {
  const data = mkdtempSync(join(tmpdir(), "yenae-store-"));
  const a = new Store(data);
  a.setValue("layout:/ws", { favourites: [], items: [{ type: "folder", id: "g", name: "Daily", scripts: ["x"] }] });
  a.setValue("moved", { a: "b" });
  const b = new Store(data);
  expect(b.getValue("layout:/ws")).toBeNull();
  expect(b.getValue("moved")).toEqual({ a: "b" });
});
