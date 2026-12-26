import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine";
import type { ToShell } from "../src/ui";
import { writePackage } from "../src/workspace";

/** Windows with an id: however often a script is started, it has one. */
let dir: string;
let engine: Engine;
const html = () => join(dir, "ws/i/src/scripts/w.html");

/** Stands in for the app's shell: keeps the open windows and hotkeys as the real one does. */
const sent: ToShell[] = [];
const open = new Map<string, string>();
const keys = new Map<string, { label: string; run: string }>();
function attach(e: Engine) {
  e.ui.attach((m) => {
    // An engine that handed over is stopped before the next one starts. Here it lives on in the
    // same process, and would clean up after the scripts it left once their host lets go of it.
    if (e !== engine) return;
    sent.push(m);
    let error: string | undefined;
    if (m.op === "window.open") open.set(m.label, m.run);
    if (m.op === "window.close") open.delete(m.label);
    if (m.op === "hotkey.open") {
      const mine = m.restore && keys.get(m.keys)?.label === m.label;
      if (!mine && keys.has(m.keys)) error = `${m.keys} is already in use.`;
      else keys.set(m.keys, m);
    }
    if (m.op === "hotkey.close") for (const [k, h] of keys) if (h.label === m.label) keys.delete(k);
    if (m.op === "cleanup") {
      for (const [l, run] of open) if (run === m.run) open.delete(l);
      for (const [k, h] of keys) if (h.run === m.run) keys.delete(k);
    }
    if ("req" in m) setTimeout(() => e.ui.fromShell({ t: "reply", req: m.req, error }), 5);
  });
}

const newEngine = () => {
  const e = new Engine(join(dir, "data"), { workspace: join(dir, "ws"), port: 0 }, { examples: false });
  attach(e);
  return e;
};

async function until(ok: () => unknown, ms = 20_000) {
  for (const end = Date.now() + ms; !ok(); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`never: ${ok}`);
}
const printed = (id: string) => (engine.runs.get(id)?.events ?? []).flatMap((e) => (e.t === "out" ? [e.text] : [])).join("");
const ops = (op: ToShell["op"]) => sent.filter((m) => m.op === op) as any[];
const start = async (script: string, params = {}, source: "manual" | "schedule" | "always" = "manual") => {
  const { id } = engine.run(script, params, source);
  await until(() => printed(id).includes("ready"));
  return id;
};
const ended = async (id: string) => (await engine.runs.whenDone(id)).status;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "yenae-window-id-"));
  engine = newEngine();
  engine.start();
  await engine.scanning;
  const script = (name: string, params: string, run: string) => ({
    exportAs: name,
    file: `${name}.ts`,
    body: `import { defineScript, window, hotkey } from "@yenae/script";\nexport default defineScript({ name: "${name}", params: { ${params} }, async run({ params }: any) { ${run} } });`,
  });
  writePackage(join(dir, "ws"), "i", [
    script(
      "one",
      `n: { type: "number", default: 1 }, title: { default: "One" }`,
      `const w = await window({ id: "main|1", html: "./w.html", title: params.title, size: [300, 200], state: { n: params.n }, api: { who: () => params.n, slow: () => new Promise(() => {}) } });
       await hotkey({ keys: "Ctrl+Alt+P", onPress: () => {} });
       console.log("ready"); await w.closed; w.set({ title: "late" }); console.log("closed"); process.exit(0);`,
    ),
    script("plain", `n: { type: "number", default: 1 }`, `const w = await window({ id: "p", html: "./w.html", state: { n: params.n } }); console.log("ready"); await w.closed;`),
    script("many", "", `const w = await window({ html: "./w.html" }); console.log("ready"); await w.closed; `),
    script("background", "", `const w = await window({ id: "b", html: "./w.html", runInBackground: true }); await Bun.sleep(50); console.log("ready", w.visible); await w.closed;`),
    script(
      "twice",
      "",
      `const show = (n: number) => window({ id: "t", html: "./w.html", state: { n }, api: { who: () => n } });
       const [a, b] = await Promise.all([show(1), show(2)]);
       console.log("same", a === b, "state", JSON.stringify(b.state), "who", b.api.who()); console.log("ready");
       await a.close(); const c = await show(3); console.log("anew", c !== a); await c.close();`,
    ),
  ]);
  writeFileSync(html(), "<p>hi</p>");
  await engine.rescan();
  expect(engine.scripts.filter((s) => s.error)).toEqual([]);
}, 60_000);

afterEach(async () => {
  engine.runs.stopAll();
  await until(() => !engine.runs.live.size);
  expect([...open]).toEqual([]);
  keys.clear();
  sent.length = 0;
});

afterAll(async () => {
  engine.stop();
  await Bun.sleep(300);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {}
});

test("a new run updates the open window, and the earlier run ends without taking it along", async () => {
  const first = await start("i#one");
  const { label, widget } = ops("window.open")[0];
  expect(widget.key).toBe("i#one|main%7C1");
  engine.ui.fromShell({ t: "view", label, msg: { kind: "call", id: 1, name: "slow", data: null } });

  const second = await start("i#one", { n: 2, title: "Two" });
  expect(await ended(first)).toBe("ok");
  expect(printed(first)).toContain("closed");
  expect(ops("window.open")).toHaveLength(1);
  expect([...open.keys()]).toEqual([label]);
  // Only what differs: it stays where the person put it. What the earlier run says after is ignored.
  expect(ops("window.set")).toMatchObject([{ label, options: { title: "Two" } }]);
  expect(Object.keys(ops("window.set")[0].options)).toEqual(["title"]);
  expect(ops("window.send").map((m) => m.msg)).toEqual([
    { kind: "reply", call: 1, error: "The script was started again." },
    { kind: "state", state: { n: 2 } },
  ]);
  expect(ops("window.focus")).toMatchObject([{ label }]);
  expect(engine.ui.windows(second)).toEqual([{ label, title: "Two" }]);

  // The view talks to the new run now, and closing the window ends that one.
  engine.ui.fromShell({ t: "view", label, msg: { kind: "call", id: 2, name: "who", data: null } });
  await until(() => ops("window.send").some((m) => m.msg.call === 2 && m.msg.value === 2));
  open.delete(label);
  engine.ui.fromShell({ t: "closed", label });
  expect(await ended(second)).toBe("ok");
}, 60_000);

test("started many times at once, there is still one window, and one run", async () => {
  const runs = [1, 2, 3, 4].map((n) => engine.run("i#plain", { n }, "manual").id);
  await until(() => engine.runs.live.size === 1 && printed([...engine.runs.live.keys()][0]!).includes("ready"));
  expect(ops("window.open")).toHaveLength(1);
  expect(open.size).toBe(1);
  // The view shows what the run that is left says.
  const [left] = [...engine.runs.live.values()];
  expect(ops("window.send").at(-1).msg).toEqual({ kind: "state", state: { n: left!.params.n } });
  for (const id of runs) if (!engine.runs.live.has(id)) expect(await ended(id)).toBe("ok");
}, 60_000);

test("without an id each run has its own window", async () => {
  await start("i#many");
  await start("i#many");
  expect(open.size).toBe(2);
}, 60_000);

test("a window whose content changed since shows the new content where it is", async () => {
  const first = await start("i#one");
  writeFileSync(html(), "<p>hi, and more</p>");
  await start("i#one");
  expect(await ended(first)).toBe("ok");
  expect(ops("window.open")).toHaveLength(1);
  expect(ops("window.send").filter((m) => m.msg.name === "yenae:update")).toHaveLength(1);
}, 60_000);

test("a scheduled run updates it quietly; one without an id is skipped while it runs", async () => {
  const first = await start("i#one");
  const many = await start("i#many");
  for (const script of ["i#one", "i#many"]) engine.setSchedule(script, "1h", script === "i#one" ? { n: 5 } : {}, true);
  await engine.scheduler.tick();
  expect(await ended(first)).toBe("ok");
  await until(() => ops("window.send").some((m) => m.msg.state?.n === 5));
  expect(ops("window.focus")).toEqual([]);
  expect([...engine.runs.live.values()].filter((r) => r.script === "i#many").map((r) => r.id)).toEqual([many]);
  for (const script of ["i#one", "i#many"]) engine.setSchedule(script, "1h", {}, false);
}, 60_000);

test("one closed to the background stays there for a scheduled run, and comes back when started by hand", async () => {
  await start("i#background");
  const { label } = ops("window.open")[0];
  engine.ui.fromShell({ t: "hidden", label });
  const quiet = await start("i#background", {}, "schedule");
  expect(printed(quiet)).toContain("ready false");
  expect(engine.ui.windows(quiet)).toEqual([{ label, title: "background", hidden: true }]);
  const byHand = await start("i#background");
  expect(printed(byHand)).toContain("ready true");
  expect(engine.ui.windows(byHand)).toEqual([{ label, title: "background" }]);
  expect(ops("window.focus")).toMatchObject([{ label }]);
}, 60_000);

test("in one run, asking twice at once gives one window with the latest state and api", async () => {
  const id = await start("i#twice");
  expect(await ended(id)).toBe("ok");
  expect(printed(id)).toContain(`same true state {"n":2} who 2`);
  expect(printed(id)).toContain("anew true");
  expect(ops("window.open")).toHaveLength(2);
}, 60_000);

test("always-on goes on with the run that took the window over", async () => {
  engine.setAlwaysOn("i#one", true);
  const first = [...engine.runs.live.values()][0]!.id;
  await until(() => printed(first).includes("ready"));
  const second = await start("i#one", { n: 2 });
  expect(await ended(first)).toBe("ok");
  // Past the wait for starting it again: the second run is taken as the one to keep on.
  await Bun.sleep(5500);
  expect([...engine.runs.live.keys()]).toEqual([second]);
  engine.runs.stop(second);
  await ended(second);
  await until(() => !engine.alwaysOnScripts().length);
}, 60_000);

test("after an update, a run still takes over the window", async () => {
  const first = await start("i#one");
  await engine.handOver();
  engine.stop();
  engine = newEngine();
  await engine.adopt();
  engine.start();
  await engine.scanning;
  await until(() => ops("window.open").length === 2);
  sent.length = 0;
  await start("i#one", { n: 9 });
  expect(await ended(first)).toBe("ok");
  expect(ops("window.open")).toEqual([]);
  expect(open.size).toBe(1);
}, 60_000);
