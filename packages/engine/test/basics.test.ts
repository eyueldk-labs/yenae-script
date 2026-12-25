import { describe, expect, test } from "bun:test";
import { coerceParams, defineScript, text } from "@yenae/script";
import { join, resolve } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { Store } from "../src/db";
import { newRunId, runId } from "../src/ids";
import { insideWorkspace, parseEvery } from "../src/paths";
import { nextTime } from "../src/scheduler";

describe("nextTime", () => {
  // Thursday 24 Dec 2026, 20:00 local time.
  const from = new Date(2026, 11, 24, 20, 0).getTime();

  test("adds an interval", () => {
    expect(nextTime("10m", from)).toBe(from + 600_000);
  });
  test("finds a cron's next time, in local time", () => {
    expect(nextTime("0 9 * * *", from)).toBe(new Date(2026, 11, 25, 9, 0).getTime());
    expect(nextTime(" 30 8 * * 1-5 ", new Date(2026, 11, 25, 9, 0).getTime())).toBe(new Date(2026, 11, 28, 8, 30).getTime());
    expect(nextTime("@daily", from)).toBe(new Date(2026, 11, 25).getTime());
  });
  test("says what is wrong with one it can't use", () => {
    expect(() => nextTime("99 9 * * *", from)).toThrow("Can't read cron");
    expect(() => nextTime("* * * * * *", from)).toThrow("Can't read cron");
    expect(() => nextTime("0 0 30 2 *", from)).toThrow("never comes up");
    expect(() => nextTime("soon", from)).toThrow("Can't read interval");
  });
});

describe("run ids", () => {
  test("a new run's id says it is a run's", () => {
    const id = newRunId();
    expect(id).toMatch(/^run_[0-9a-z]{26}$/);
    expect(runId(id)).toBe(id);
  });
  test("runs from older versions keep theirs", () => {
    expect(runId("0b9d6a52-9e6e-4c0e-8a57-3f3b1a1f6c11")).toBe("0b9d6a52-9e6e-4c0e-8a57-3f3b1a1f6c11");
  });
  test("anything else is refused", () => {
    for (const bad of [undefined, "", "script_01h455vb4pex5vsknk084sn02q", "run_nope", "01h455vb4pex5vsknk084sn02q"]) expect(() => runId(bad)).toThrow("Not a run id");
  });
});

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
