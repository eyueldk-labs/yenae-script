import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine";
import type { ToShell } from "../src/ui";
import { writePackage } from "../src/workspace";

/** Open windows follow their files, and a restart keeps them (ui.ts, views.ts, engine.ts). */
let dir: string;
let engine: Engine;
const sent: ToShell[] = [];
const open = new Set<string>();

const at = (file: string) => join(dir, "ws/l/src/scripts", file);
async function until(ok: () => unknown, ms = 20_000) {
  for (const end = Date.now() + ms; !ok(); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`never: ${ok}`);
}
const ops = (op: ToShell["op"]) => sent.filter((m) => m.op === op) as any[];
const updates = () => ops("window.send").flatMap((m) => (m.msg.name === "yenae:update" ? [m.msg.data] : []));
const output = (id: string) => JSON.stringify(engine.runs.get(id)?.events ?? []);
const start = async (script: string, params = {}) => {
  const { id } = engine.run(script, params, "manual");
  await until(() => output(id).includes("ready") || engine.runs.get(id)!.endedAt);
  if (!output(id).includes("ready")) throw new Error(output(id));
  return id;
};
const view = (text: string) => `import { useScript } from "@yenae/script/view";\nexport default function V() { useScript(); return <p className="p-4">${text}</p>; }\n`;
const script = (title: string, more = "") => `import { defineScript, window, hotkey } from "@yenae/script";
import V from "./v";
export default defineScript({ name: "one", params: { key: { type: "secret", default: "none" } }, async run({ params }) {
  const w = await window({ view: V, title: "${title}", state: { key: params.key }, api: { title: () => "${title}" } });
  const h = await hotkey({ keys: "Ctrl+Alt+L", onPress() {} });
  ${more}
  console.log("ready"); await w.closed; h.close();
} });`;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "yenae-live-"));
  engine = new Engine(join(dir, "data"), { workspace: join(dir, "ws"), port: 0 }, { examples: false });
  const keys = new Map<string, string>();
  engine.ui.attach((m) => {
    sent.push(m);
    let error: string | undefined;
    if (m.op === "window.open") open.add(m.label);
    if (m.op === "window.close") open.delete(m.label);
    if (m.op === "hotkey.open") {
      if (keys.has(m.keys)) error = `${m.keys} is already in use.`;
      else keys.set(m.keys, m.run);
    }
    if (m.op === "cleanup") for (const [k, run] of keys) if (run === m.run) keys.delete(k);
    if (m.op === "hotkey.close") keys.clear();
    if ("req" in m) setTimeout(() => engine.ui.fromShell({ t: "reply", req: m.req, error }), 5);
  });
  engine.start();
  await engine.scanning;
  writePackage(join(dir, "ws"), "l", [
    { exportAs: "one", file: "one.ts", body: script("One") },
    { exportAs: "page", file: "page.ts", body: `import { defineScript, window } from "@yenae/script";\nexport default defineScript({ name: "page", async run() { const w = await window({ html: "./w.html" }); console.log("ready"); await w.closed; } });` },
  ]);
  writeFileSync(at("v.tsx"), view("first"));
  writeFileSync(at("w.html"), "<p>hi</p>");
  await engine.rescan();
  expect(engine.scripts.filter((s) => s.error)).toEqual([]);
}, 60_000);

afterEach(async () => {
  engine.runs.stopAll();
  await until(() => !engine.runs.live.size);
  expect([...open]).toEqual([]);
  sent.length = 0;
});

afterAll(async () => {
  engine.stop();
  await Bun.sleep(300);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {}
});

test("saving a view updates its open window while the script runs on", async () => {
  const run = await start("l#one");
  const built = join(ops("window.open")[0].dir, "_entry.js");
  writeFileSync(at("v.tsx"), view("second"));
  // Nothing but the file watcher picks it up.
  await until(() => updates().length);
  expect(updates()).toEqual([{ code: true }]);
  expect(readFileSync(built, "utf8")).toContain("second");
  expect(engine.runs.live.has(run)).toBe(true);
  expect(engine.runs.live.get(run)!.outdated).toBeFalsy();
  expect(ops("window.open")).toHaveLength(1);
  expect(ops("window.close")).toEqual([]);

  // Saved again without a change: the window isn't bothered.
  writeFileSync(at("v.tsx"), view("second"));
  await engine.ui.refresh();
  expect(updates()).toHaveLength(1);
}, 60_000);

test("a view with a mistake leaves the window as it was, and says so once", async () => {
  const run = await start("l#one");
  const built = join(ops("window.open")[0].dir, "_entry.js");
  const before = readFileSync(built, "utf8");
  writeFileSync(at("v.tsx"), "export default function V() { return <p>half");
  await engine.ui.refresh();
  await engine.ui.refresh();
  expect(updates()).toEqual([]);
  expect(readFileSync(built, "utf8")).toBe(before);
  expect(output(run).split("keeps its last version")).toHaveLength(2);
  writeFileSync(at("v.tsx"), view("mended"));
  await engine.ui.refresh();
  expect(updates()).toEqual([{ code: true }]);

  // It built, but the window couldn't draw it.
  engine.ui.fromShell({ t: "view", label: ops("window.open")[0].label, msg: { kind: "emit", name: "yenae:update-failed", data: "x is undefined" } });
  expect(output(run)).toContain("x is undefined");
}, 60_000);

test("an HTML window loads again when its files change", async () => {
  await start("l#page");
  const { files } = ops("window.open")[0];
  writeFileSync(at("w.html"), "<p>changed</p>");
  await engine.ui.refresh();
  expect(updates()).toEqual([{ code: true }]);
  expect(readFileSync(files["w.html"], "utf8")).toStartWith("<p>changed</p>");
}, 60_000);

test("a restart brings the script's new code to the same window, with the same values", async () => {
  const first = await start("l#one", { key: "s3cret" });
  const { label } = ops("window.open")[0];
  writeFileSync(at("one.ts"), script("Two"));
  await engine.rescan();
  expect(engine.runs.live.get(first)!.outdated).toBe(true);
  expect(updates()).toEqual([]);

  const [next, same] = await Promise.all([engine.restart(first), engine.restart(first)]);
  expect(same.id).toBe(next.id);
  await until(() => output(next.id).includes("ready"));
  expect((await engine.runs.whenDone(first)).status).toBe("stopped");
  expect(ops("window.open")).toHaveLength(1);
  expect(ops("window.close")).toEqual([]);
  expect(ops("window.set")).toMatchObject([{ label, options: { title: "Two" } }]);
  expect(ops("window.send").at(-1).msg).toEqual({ kind: "state", state: { key: "s3cret" } });
  expect(JSON.stringify(engine.runs.get(next.id))).not.toContain("s3cret");
  expect(engine.runs.live.get(next.id)!.outdated).toBeFalsy();

  engine.ui.fromShell({ t: "view", label, msg: { kind: "call", id: 1, name: "title", data: null } });
  await until(() => ops("window.send").some((m) => m.msg.call === 1 && m.msg.value === "Two"));
}, 60_000);

test("a window the restarted script doesn't open again closes", async () => {
  const first = await start("l#one");
  writeFileSync(at("one.ts"), `import { defineScript } from "@yenae/script";\nexport default defineScript({ name: "one", async run() { console.log("ready"); await Bun.sleep(300); } });`);
  await engine.rescan();
  const next = await engine.restart(first);
  expect(open.size).toBe(1);
  await engine.runs.whenDone(next.id);
  await until(() => !open.size);
}, 60_000);

test("a script with a mistake isn't stopped to restart it", async () => {
  writeFileSync(at("one.ts"), script("Three"));
  await engine.rescan();
  const run = await start("l#one");
  writeFileSync(at("one.ts"), "export default nonsense(");
  await engine.rescan();
  await expect(engine.restart(run)).rejects.toThrow("mistake");
  await Bun.sleep(100);
  expect(engine.runs.live.has(run)).toBe(true);
  writeFileSync(at("one.ts"), script("Three"));
  await engine.rescan();
}, 60_000);

test("always-on restarts for a change to its code, not to its view", async () => {
  engine.setAlwaysOn("l#one", true);
  const first = [...engine.runs.live.values()][0]!.id;
  await until(() => output(first).includes("ready"));
  await engine.writeFile("l#one", "src/scripts/v.tsx", view("third"));
  await until(() => updates().length);
  expect([...engine.runs.live.keys()]).toEqual([first]);
  await engine.writeFile("l#one", "src/scripts/one.ts", script("Four"));
  await until(() => !engine.runs.live.has(first) && engine.runs.live.size);
  const [next] = [...engine.runs.live.values()];
  expect(next!.source).toBe("always");
  await until(() => output(next!.id).includes("ready"));
  expect(ops("window.open")).toHaveLength(1);
  // Still looked after: a person's Stop turns it off.
  await Bun.sleep(1500);
  engine.runs.stop(next!.id);
  await until(() => !engine.alwaysOnScripts().length);
}, 60_000);
