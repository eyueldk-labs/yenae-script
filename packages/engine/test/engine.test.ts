import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine";

let dir: string;
let engine: Engine;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "yenae-test-"));
  const ws = join(dir, "ws");
  engine = new Engine(join(dir, "data"), { workspace: ws, port: 0 }, { examples: false });
  engine.start();
  await engine.scanning;
  await engine.newProject("p");
  mkdirSync(join(ws, "p/scripts/sub"), { recursive: true });
  writeFileSync(
    join(ws, "p/scripts/ask.ts"),
    `import { defineScript, number, ask, show } from "@yenae/script";
export default defineScript({
  name: "Ask", icon: "message", params: { n: number().default(2) },
  async run({ n }) {
    console.log("n is", n);
    const ok = await ask.confirm("Go?");
    show.text(ok ? "went" : "stayed");
    return [{ n }];
  },
});`,
  );
  writeFileSync(join(ws, "p/scripts/sub/plain.ts"), `// Says hi\nconsole.log("hi from plain");`);
  writeFileSync(join(ws, "p/scripts/broken.ts"), `import { defineScript } from "@yenae/script";\nimport "does-not-exist";\nexport default defineScript({ name: "B", run() {} });`);
  await engine.rescan();
}, 60_000);

afterAll(async () => {
  engine.stop();
  // Windows keeps files locked for a moment after the runs end; cleanup is best effort.
  await Bun.sleep(200);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {}
});

test("scan finds scripts, folders and params", () => {
  const ids = engine.scripts.map((s) => s.id);
  expect(ids).toEqual(["p/scripts/ask.ts", "p/scripts/broken.ts", "p/scripts/sub/plain.ts"]);
  const ask = engine.script("p/scripts/ask.ts");
  expect(ask.name).toBe("Ask");
  expect(ask.params.n?.default).toBe(2);
  const plain = engine.script("p/scripts/sub/plain.ts");
  expect(plain.plain).toBe(true);
  expect(plain.folder).toBe("sub");
  expect(plain.description).toBe("Says hi");
  expect(ask.asks).toBe(true);
  expect(ask.icon).toBe("message");
  expect(plain.asks).toBe(false);
  expect(engine.script("p/scripts/broken.ts").error).toContain("does-not-exist");
});

test("a run asks, gets an answer and shows results", async () => {
  const run = engine.run("p/scripts/ask.ts", { n: "5" }, "manual");
  // Wait for the question.
  for (let i = 0; i < 100 && !engine.runs.live.get(run.id)?.pendingAsk; i++) await Bun.sleep(50);
  const live = engine.runs.live.get(run.id)!;
  expect(live.status).toBe("waiting");
  engine.runs.answer(run.id, live.pendingAsk!.id, true);
  const done = await engine.runs.whenDone(run.id);
  expect(done.status).toBe("ok");
  const saved = engine.store.getRun(run.id)!;
  const out = saved.events.filter((e) => e.t === "out").map((e: any) => e.text).join("");
  expect(out).toContain("n is 5");
  const shown = saved.events.filter((e) => e.t === "show").map((e: any) => e.item);
  expect(shown).toEqual([{ kind: "text", text: "went" }, { kind: "table", rows: [{ n: 5 }] }]);
}, 30_000);

test("plain scripts run and exit on their own", async () => {
  const run = engine.run("p/scripts/sub/plain.ts", {}, "manual");
  const done = await engine.runs.whenDone(run.id);
  expect(done.status).toBe("ok");
});

test("stop ends a run", async () => {
  const run = engine.run("p/scripts/ask.ts", {}, "manual");
  for (let i = 0; i < 100 && !engine.runs.live.get(run.id)?.pendingAsk; i++) await Bun.sleep(50);
  engine.runs.stop(run.id);
  const done = await engine.runs.whenDone(run.id);
  expect(done.status).toBe("stopped");
  const last = engine.store.getRun(run.id)!.events.at(-1) as any;
  expect(last.text).toMatch(/^Stopped in /);
  expect(last.text).not.toContain("exit");
}, 30_000);

test("state shows each schedule's last run and recent runs", async () => {
  engine.setSchedule("p/scripts/sub/plain.ts", "1h", {}, true);
  let sched: any;
  for (let i = 0; i < 100; i++) {
    sched = engine.state().schedules.find((s) => s.script === "p/scripts/sub/plain.ts");
    if (sched?.last && sched.last.status !== "running") break;
    await Bun.sleep(50);
  }
  expect(sched.last.status).toBe("ok");
  expect(sched.last.source).toBe("schedule");
  expect(sched.last.events).toBeUndefined();
  const recent = engine.state().recent;
  expect(recent[0]!.id).toBe(sched.last.id);
  engine.setSchedule("p/scripts/sub/plain.ts", "1h", {}, false);
}, 30_000);

test("the layout is saved, normalized and shown in state", () => {
  const saved = engine.saveLayout({
    favourites: ["p/scripts/ask.ts"],
    items: [{ type: "folder", id: "f", name: "Mine", scripts: ["p/scripts/sub/plain.ts", "p/scripts/ask.ts"] }],
  });
  expect(saved.items[0]).toEqual({ type: "folder", id: "f", name: "Mine", scripts: ["p/scripts/sub/plain.ts", "p/scripts/ask.ts"] });
  expect(saved.items.slice(1)).toEqual([{ type: "script", id: "p/scripts/broken.ts" }]);
  const st = engine.state();
  expect(st.layout).toEqual(saved);
  expect(st.lastRuns["p/scripts/ask.ts"]?.script).toBe("p/scripts/ask.ts");
});

test("busy while a run is live", async () => {
  const run = engine.run("p/scripts/ask.ts", {}, "manual");
  expect(engine.busy()).toEqual({ busy: true, reason: "a script is running" });
  for (let i = 0; i < 100 && !engine.runs.live.get(run.id)?.pendingAsk; i++) await Bun.sleep(50);
  engine.runs.stop(run.id);
  await engine.runs.whenDone(run.id);
  expect(engine.busy().reason).not.toBe("a script is running");
}, 30_000);

test("an agent's work shows as a run of the script: steps, messages, done", async () => {
  const { AGENTS } = await import("../src/agents");
  const claude = AGENTS.find((a) => a.id === "claude")!;
  const lines = [
    { type: "system", subtype: "init" },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "/ws/p/scripts/x.ts" } }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__yenae-script__run_script", input: {} }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "It now lists your files." }] } },
    { type: "result", subtype: "success", is_error: false, result: "It now lists your files." },
  ];
  const code = `for (const l of ${JSON.stringify(lines.map((l) => JSON.stringify(l)))}) console.log(l);`;
  const run = engine.runs.startAgent("p/scripts/ask.ts", claude, [process.execPath, "-e", code], process.cwd(), undefined, "list files");
  // An agent at work holds back updates (a restart would cut it off), but not schedules.
  expect(engine.busy().reason).toBe("a script is being written");
  expect(engine.runs.isRunning("p/scripts/ask.ts")).toBe(false);
  const done = await engine.runs.whenDone(run.id);
  expect(done.status).toBe("ok");
  const ev = engine.store.getRun(run.id)!.events as any[];
  const sys = ev.filter((e) => e.t === "sys").map((e) => e.text);
  expect(sys).toContain("Writing x.ts");
  expect(sys).toContain("Trying the script");
  expect(ev.filter((e) => e.t === "show").length).toBe(1); // the final summary isn't repeated
}, 30_000);

test("delete moves a script to the trash; restore puts it back with its schedule", async () => {
  writeFileSync(join(engine.settings.workspace, "p/scripts/tmp-del.ts"), `console.log("bye")`);
  await engine.rescan();
  engine.setSchedule("p/scripts/tmp-del.ts", "1h", {}, true);
  const trash = await engine.deleteScript("p/scripts/tmp-del.ts");
  expect(engine.state().scripts.some((s: any) => s.id === "p/scripts/tmp-del.ts")).toBe(false);
  expect(engine.store.schedules().find((s) => s.script === "p/scripts/tmp-del.ts")?.enabled).toBe(false);
  const id = await engine.restoreScript(trash);
  expect(id).toBe("p/scripts/tmp-del.ts");
  expect(engine.state().scripts.some((s: any) => s.id === id)).toBe(true);
  expect(engine.store.schedules().find((s) => s.script === id)?.enabled).toBe(true);
}, 30_000);

test("startup scripts run once after the computer starts, not after an app restart", async () => {
  const data = join(dir, "data");
  engine.setStartup("p/scripts/sub/plain.ts", true, {});
  expect(engine.state().startup).toEqual(["p/scripts/sub/plain.ts"]);

  // Same boot: an engine restart doesn't run it.
  const e2 = new Engine(data, { workspace: join(dir, "ws"), port: 0 }, { examples: false });
  e2.start();
  await e2.scanning;
  await Bun.sleep(300);
  expect(e2.store.listRuns("p/scripts/sub/plain.ts", 50).filter((r) => r.source === "startup").length).toBe(0);
  e2.stop();

  // A new boot (pretend the last one was long ago): it runs.
  const f = join(data, "startup.json");
  const v = JSON.parse(await Bun.file(f).text());
  writeFileSync(f, JSON.stringify({ ...v, boot: 1 }));
  const e3 = new Engine(data, { workspace: join(dir, "ws"), port: 0 }, { examples: false });
  e3.start();
  for (let i = 0; i < 50 && e3.store.listRuns("p/scripts/sub/plain.ts", 50).filter((r) => r.source === "startup").length === 0; i++) await Bun.sleep(100);
  expect(e3.store.listRuns("p/scripts/sub/plain.ts", 50).filter((r) => r.source === "startup").length).toBe(1);
  e3.stop();
  engine.setStartup("p/scripts/sub/plain.ts", false);
  expect(engine.state().startup).toEqual([]);
});

test("a secret value reaches the script but is never kept in its history", async () => {
  writeFileSync(
    join(dir, "ws", "p/scripts/key.ts"),
    `import { defineScript, secret } from "@yenae/script";
export default defineScript({ name: "Key", params: { key: secret() }, run({ key }) { return "got " + key.length; } });`,
  );
  await engine.rescan();
  const run = engine.run("p/scripts/key.ts", { key: "hunter22" }, "manual");
  const done = await engine.runs.whenDone(run.id);
  expect(done.status).toBe("ok");
  expect(JSON.stringify(engine.runs.get(run.id)!.events)).toContain("got 8");
  expect(engine.store.getRun(run.id)!.params).toEqual({ key: "••••••" });
  expect(JSON.stringify(engine.store.getRun(run.id))).not.toContain("hunter22");
});

test("an agent's question waits in the app, and the answer goes back to it", async () => {
  const { AGENTS } = await import("../src/agents");
  const claude = AGENTS.find((a) => a.id === "claude")!;
  const run = engine.runs.startAgent("p/scripts/ask.ts", claude, [process.execPath, "-e", "await Bun.sleep(5000)"], process.cwd(), undefined, "t");
  const answer = engine.runs.askFromAgent(run.id, { kind: "select", message: "Which drive?", options: [{ value: "D:", label: "D:" }] });
  const live = engine.runs.get(run.id)!;
  expect(live.status).toBe("waiting");
  expect((live.pendingAsk as any).request.message).toBe("Which drive?");
  engine.runs.answer(run.id, (live.pendingAsk as any).id, "D:");
  expect(await answer).toBe("D:");
  expect(engine.runs.get(run.id)!.status).toBe("running");
  engine.runs.stop(run.id);
  await engine.runs.whenDone(run.id);
}, 30_000);

test("presets are kept per script, named once each", () => {
  const saved = engine.setPresets("p/scripts/ask.ts", [
    { name: " Small ", values: { n: 1 } },
    { name: "small", values: { n: 9 } },
    { name: "", values: {} },
    { name: "Big", values: { n: 100 } },
  ]);
  expect(saved.map((p) => p.name)).toEqual(["Small", "Big"]);
  expect(engine.state().presets["p/scripts/ask.ts"]![1]!.values).toEqual({ n: 100 });
  engine.setPresets("p/scripts/ask.ts", []);
  expect(engine.state().presets["p/scripts/ask.ts"]).toBeUndefined();
});

test("old packages become single files, and history, schedule, group and presets follow", async () => {
  const root = mkdtempSync(join(tmpdir(), "yenae-split-"));
  const ws = join(root, "ws");
  const data = join(root, "data");
  // An older app: one package with two scripts, and things remembered about one of them.
  const before = new Engine(data, { workspace: ws, port: 0 }, { examples: false });
  before.stop();
  rmSync(join(ws, ".yenae", "split-packages.json"), { force: true });
  mkdirSync(join(ws, "tools/scripts"), { recursive: true });
  writeFileSync(join(ws, "tools/package.json"), JSON.stringify({ name: "tools" }));
  writeFileSync(join(ws, "tools/scripts/a.ts"), `console.log("a")`);
  writeFileSync(join(ws, "tools/scripts/b.ts"), `console.log("b")`);
  before.store.insertRun({ id: "r1", script: "tools/scripts/a.ts", params: {}, source: "manual", status: "ok", exitCode: 0, error: null, startedAt: 1, endedAt: 2 } as any);
  before.store.saveSchedule({ script: "tools/scripts/a.ts", every: "1h", params: {}, enabled: false, nextRun: null, lastRunId: null });
  before.store.setValue((before as any).layoutKey, { favourites: [], items: [{ type: "folder", id: "g", name: "Daily", scripts: ["tools/scripts/a.ts"] }] });
  writeFileSync(join(data, "presets.json"), JSON.stringify({ "tools/scripts/a.ts": [{ name: "P", values: {} }] }));

  const e = new Engine(data, { workspace: ws, port: 0 }, { examples: false });
  e.start();
  await e.scanning;
  const st = e.state();
  expect(st.scripts.map((s) => s.id).sort()).toEqual(["a.ts", "b.ts"]);
  expect(e.store.listRuns("a.ts", 10).map((r) => r.id)).toEqual(["r1"]);
  expect(st.schedules.map((s) => s.script)).toEqual(["a.ts"]);
  expect(st.layout.items.find((i) => i.type === "folder")).toEqual({ type: "folder", id: "g", name: "Daily", scripts: ["a.ts"] });
  expect(Object.keys(st.presets)).toEqual(["a.ts"]);
  expect(st.moved["tools/scripts/a.ts"]).toBe("a.ts");
  e.stop();
}, 30_000);

test("a single file in the scripts folder is a script, with @yenae/script and no install", async () => {
  const ws = join(dir, "ws");
  writeFileSync(join(ws, "solo.ts"), `import { defineScript, text } from "@yenae/script";\nexport default defineScript({ name: "Solo", params: { who: text().default("you") }, run: ({ who }) => "hi " + who });`);
  await engine.rescan();
  const s = engine.script("solo.ts");
  expect(s.name).toBe("Solo");
  expect(s.error).toBeUndefined();
  const run = engine.run("solo.ts", { who: "Ann" }, "manual");
  expect((await engine.runs.whenDone(run.id)).status).toBe("ok");
  expect(JSON.stringify(engine.runs.get(run.id)!.events)).toContain("hi Ann");
}, 30_000);

test("a script's packages are fetched before its first run, even ones loaded inside run()", async () => {
  const ws = join(dir, "ws");
  const cache = process.env.BUN_INSTALL_CACHE_DIR!;
  writeFileSync(join(ws, "later.ts"), `// Loads a package only when it runs\nconst { default: isOdd } = await import("is-odd@3");\nconsole.log(isOdd(3));`);
  await engine.rescan();
  const fetched = () => require("node:fs").readdirSync(cache).some((n: string) => n.startsWith("is-odd@3"));
  for (let i = 0; i < 100 && !fetched(); i++) await Bun.sleep(200);
  expect(fetched()).toBe(true);
}, 40_000);
