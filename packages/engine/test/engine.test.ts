import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine";
import { writePackage } from "../src/workspace";

let dir: string;
let engine: Engine;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "yenae-test-"));
  const ws = join(dir, "ws");
  engine = new Engine(join(dir, "data"), { workspace: ws, port: 0 }, { examples: false });
  engine.start();
  await engine.scanning;
  writePackage(ws, "p", [
    {
      exportAs: "ask",
      file: "ask.ts",
      body: `import { defineScript, ask, show } from "@yenae/script";
export default defineScript({
  name: "Ask", icon: "message", params: { n: { type: "number", default: 2 } },
  async run({ params: { n } }) {
    console.log("n is", n);
    const ok = await ask({ type: "boolean", label: "Go?" });
    show(ok ? "went" : "stayed");
    return [{ n }];
  },
});`,
    },
    { exportAs: "hi", file: "hi.ts", body: `import { defineScript } from "@yenae/script";\nexport default defineScript({ name: "Hi", description: "Says hi", run() { console.log("hi from plain"); } });` },
  ]);
  writePackage(ws, "q", [{ exportAs: "default", file: "broken.ts", body: `import { defineScript } from "@yenae/script";\nimport "does-not-exist";\nexport default defineScript({ name: "B", run() {} });` }]);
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

test("scan finds each script a package exports, with its form", () => {
  const ids = engine.scripts.map((s) => s.id);
  expect(ids).toEqual(["p#ask", "p#hi", "q"]);
  const ask = engine.script("p#ask");
  expect(ask.name).toBe("Ask");
  expect(ask.params.n?.default).toBe(2);
  expect(ask.asks).toBe(true);
  expect(ask.icon).toBe("message");
  expect(ask.file.endsWith(join("p", "src", "scripts", "ask.ts"))).toBe(true);
  expect(ask.path.endsWith(join("p", "src", "index.ts"))).toBe(true);
  const hi = engine.script("p#hi");
  expect(hi.description).toBe("Says hi");
  expect(hi.asks).toBe(false);
  expect(engine.script("q").error).toContain("does-not-exist");
});

test("the editor sees the package's own files, not installs or lockfiles", async () => {
  const { main, files } = engine.packageFiles("p#hi");
  expect(main).toBe("src/scripts/hi.ts");
  const paths = files.map((f) => f.path);
  expect(paths).toContain("src/index.ts");
  expect(paths).toContain("package.json");
  expect(paths.some((p) => p.startsWith("node_modules/") || p.startsWith(".") || p === "bun.lock")).toBe(false);
  expect(engine.readFile("p#hi", "src/index.ts").text).toContain("./scripts/hi");
  expect(() => engine.readFile("p#hi", "../q/package.json")).toThrow();
  const hi = engine.readFile("p#hi", "src/scripts/hi.ts").text!;
  expect((await engine.writeFile("p#hi", "src/scripts/hi.ts", hi.replace("Says hi", "Says hello"))).error).toBeNull();
  expect(engine.script("p#hi").description).toBe("Says hello");
  await engine.writeFile("p#hi", "src/scripts/hi.ts", hi);
});

test("a run asks, gets an answer and shows results", async () => {
  const run = engine.run("p#ask", { n: "5" }, "manual");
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
  const run = engine.run("p#hi", {}, "manual");
  const done = await engine.runs.whenDone(run.id);
  expect(done.status).toBe("ok");
});

test("stop ends a run", async () => {
  const run = engine.run("p#ask", {}, "manual");
  for (let i = 0; i < 100 && !engine.runs.live.get(run.id)?.pendingAsk; i++) await Bun.sleep(50);
  engine.runs.stop(run.id);
  const done = await engine.runs.whenDone(run.id);
  expect(done.status).toBe("stopped");
  const last = engine.store.getRun(run.id)!.events.at(-1) as any;
  expect(last.text).toMatch(/^Stopped in /);
  expect(last.text).not.toContain("exit");
}, 30_000);

test("state shows each schedule's last run and recent runs", async () => {
  engine.setSchedule("p#hi", "1h", {}, true);
  let sched: any;
  for (let i = 0; i < 100; i++) {
    sched = engine.state().schedules.find((s) => s.script === "p#hi");
    if (sched?.last && sched.last.status !== "running") break;
    await Bun.sleep(50);
  }
  expect(sched.last.status).toBe("ok");
  expect(sched.last.source).toBe("schedule");
  expect(sched.last.events).toBeUndefined();
  const recent = engine.state().recent;
  expect(recent[0]!.id).toBe(sched.last.id);
  engine.setSchedule("p#hi", "1h", {}, false);
}, 30_000);

test("a cron waits for its time, runs when it is due, and then waits for the next", async () => {
  const minutes = (n: number) => { const d = new Date(Date.now() + n * 60_000); return `${d.getMinutes()} ${d.getHours()} * * *`; };
  const cron = minutes(120);
  const before = engine.state().lastRuns["p#hi"]?.id;
  const row = engine.setSchedule("p#hi", cron, {}, true);
  expect(row.nextRun!).toBeGreaterThan(Date.now() + 60 * 60_000);
  await engine.scheduler.tick();
  expect(engine.state().lastRuns["p#hi"]?.id).toBe(before);

  engine.store.saveSchedule({ ...row, nextRun: Date.now() - 1000 });
  await engine.scheduler.tick();
  const after = engine.store.schedules().find((s) => s.script === "p#hi")!;
  expect(after.lastRunId).not.toBe(row.lastRunId);
  expect(after.nextRun).toBe(row.nextRun);
  await engine.runs.whenDone(after.lastRunId!);

  expect(() => engine.setSchedule("p#hi", "0 25 * * *", {}, true)).toThrow("Can't read cron");
  expect(engine.store.schedules().find((s) => s.script === "p#hi")!.every).toBe(cron);
  expect(engine.setSchedule("p#hi", "unreadable", {}, false)).toMatchObject({ enabled: false, nextRun: null });
}, 30_000);

test("state carries each script's last run", () => {
  expect(engine.state().lastRuns["p#ask"]?.script).toBe("p#ask");
});

test("busy only while a run is starting: a running script carries on through an update", async () => {
  const run = engine.run("p#ask", {}, "manual");
  expect(engine.busy()).toEqual({ busy: true, reason: "a script is starting" });
  for (let i = 0; i < 100 && !engine.runs.live.get(run.id)?.pendingAsk; i++) await Bun.sleep(50);
  expect(engine.busy()).toEqual({ busy: false });
  engine.runs.stop(run.id);
  await engine.runs.whenDone(run.id);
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
  const run = engine.runs.startAgent("p#ask", claude, [process.execPath, "-e", code], process.cwd(), undefined, "list files");
  // An agent at work holds back updates (a restart would cut it off), but not schedules.
  expect(engine.busy().reason).toBe("a script is being written");
  expect(engine.runs.isRunning("p#ask")).toBe(false);
  const done = await engine.runs.whenDone(run.id);
  expect(done.status).toBe("ok");
  const ev = engine.store.getRun(run.id)!.events as any[];
  const sys = ev.filter((e) => e.t === "sys").map((e) => e.text);
  expect(sys).toContain("Writing x.ts");
  expect(sys).toContain("Trying the script");
  expect(ev.filter((e) => e.t === "show").length).toBe(1); // the final summary isn't repeated
}, 30_000);

test("delete takes a script out of its package (or the whole package when alone); restore puts it back", async () => {
  const ws = engine.settings.workspace;
  // One of several: its file goes, and so does the line exporting it.
  writeFileSync(join(ws, "p/src/scripts/tmp-del.ts"), `import { defineScript } from "@yenae/script";\nexport default defineScript({ name: "Tmp", run() {} });`);
  writeFileSync(join(ws, "p/src/index.ts"), (await Bun.file(join(ws, "p/src/index.ts")).text()) + `export { default as tmpDel } from "./scripts/tmp-del";\n`);
  await engine.rescan();
  engine.setSchedule("p#tmpDel", "1h", {}, true);
  const trash = await engine.deleteScript("p#tmpDel");
  expect(engine.state().scripts.map((s: any) => s.id)).toEqual(["p#ask", "p#hi", "q"]);
  expect(await Bun.file(join(ws, "p/src/index.ts")).text()).not.toContain("tmp-del");
  expect(engine.store.schedules().find((s) => s.script === "p#tmpDel")?.enabled).toBe(false);
  expect(await engine.restoreScript(trash)).toBe("p#tmpDel");
  expect(engine.state().scripts.some((s: any) => s.id === "p#tmpDel")).toBe(true);
  expect(engine.store.schedules().find((s) => s.script === "p#tmpDel")?.enabled).toBe(true);

  // Alone in its package: the whole package goes, and comes back.
  const { id: solo } = await engine.newScript("Solo one");
  const t2 = await engine.deleteScript(solo);
  expect(require("node:fs").existsSync(join(ws, solo))).toBe(false);
  expect(await engine.restoreScript(t2)).toBe(solo);
  expect(engine.script(solo).name).toBe("Solo one");
}, 30_000);

test("a package can be deleted while its script, or a program that script opened, is still running", async () => {
  // Both sit in the package's folder, and Windows doesn't let such a folder be moved.
  const ws = engine.settings.workspace;
  writePackage(ws, "opener", [
    {
      exportAs: "default",
      file: "opener.ts",
      body: `import { defineScript } from "@yenae/script";
import { spawn } from "node:child_process";
export default defineScript({ name: "Opener", params: { stay: { type: "boolean", default: false } }, async run({ params }) {
  const program = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
  program.unref();
  console.log("pid", program.pid);
  if (params.stay) await new Promise((r) => setTimeout(r, 60000));
} });`,
    },
  ]);
  await engine.rescan();
  const printed = (id: string) => (engine.runs.get(id)!.events as any[]).map((e) => e.text ?? "").join("");
  const program = (id: string) => Number(printed(id).match(/pid (\d+)/)?.[1]);

  const opened = engine.run("opener", {}, "manual");
  expect((await engine.runs.whenDone(opened.id)).status).toBe("ok");
  const pid = program(opened.id);
  try {
    process.kill(pid, 0); // Still open.
    const trash = await engine.deleteScript("opener");
    expect(engine.scripts.some((s) => s.id === "opener")).toBe(false);
    expect(existsSync(join(ws, "opener/package.json"))).toBe(false);
    // The empty folder can be there still; that doesn't stop it from being put back.
    mkdirSync(join(ws, "opener"), { recursive: true });
    expect(await engine.restoreScript(trash)).toBe("opener");
    expect(engine.script("opener").error).toBeUndefined();
  } finally {
    process.kill(pid);
  }

  const going = engine.run("opener", { stay: true }, "manual");
  while (!program(going.id)) await Bun.sleep(20);
  try {
    await engine.deleteScript("opener");
    expect(engine.runs.get(going.id)!.status).toBe("stopped");
    expect(existsSync(join(ws, "opener/package.json"))).toBe(false);
  } finally {
    try {
      process.kill(program(going.id));
    } catch {} // Stopped along with the script (Windows).
  }
}, 60_000);

test.if(process.platform === "win32")("a package that can't be deleted stays whole, with its settings", async () => {
  const ws = engine.settings.workspace;
  const { id } = await engine.newScript("Held one");
  engine.setSchedule(id, "1h", {}, true);
  const files = engine.packageFiles(id).files;
  const holder = Bun.spawn([process.execPath, "-e", "console.log('up'); setTimeout(() => {}, 60000)"], { cwd: join(ws, id, "src"), stdout: "pipe" });
  try {
    await holder.stdout.getReader().read();
    await expect(engine.deleteScript(id)).rejects.toThrow("Another program is using");
  } finally {
    holder.kill();
    await holder.exited;
  }
  expect(engine.packageFiles(id).files).toEqual(files);
  expect(engine.script(id).error).toBeUndefined();
  expect(engine.store.schedules().find((s) => s.script === id)?.enabled).toBe(true);
  await engine.deleteScript(id);
  expect(existsSync(join(ws, id))).toBe(false);
}, 60_000);

test("startup scripts run once after the computer starts, not after an app restart", async () => {
  const data = join(dir, "data");
  engine.setStartup("p#hi", true, {});
  expect(engine.state().startup).toEqual(["p#hi"]);

  // Same boot: an engine restart doesn't run it.
  const e2 = new Engine(data, { workspace: join(dir, "ws"), port: 0 }, { examples: false });
  e2.start();
  await e2.scanning;
  await Bun.sleep(300);
  expect(e2.store.listRuns("p#hi", 50).filter((r) => r.source === "startup").length).toBe(0);
  e2.stop();

  // A new boot (pretend the last one was long ago): it runs.
  const f = join(data, "startup.json");
  const v = JSON.parse(await Bun.file(f).text());
  writeFileSync(f, JSON.stringify({ ...v, boot: 1 }));
  const e3 = new Engine(data, { workspace: join(dir, "ws"), port: 0 }, { examples: false });
  e3.start();
  for (let i = 0; i < 50 && e3.store.listRuns("p#hi", 50).filter((r) => r.source === "startup").length === 0; i++) await Bun.sleep(100);
  expect(e3.store.listRuns("p#hi", 50).filter((r) => r.source === "startup").length).toBe(1);
  e3.stop();
  engine.setStartup("p#hi", false);
  expect(engine.state().startup).toEqual([]);
});

test("a secret value reaches the script but is never kept in its history", async () => {
  writePackage(join(dir, "ws"), "k", [
    { exportAs: "default", file: "key.ts", body: `import { defineScript } from "@yenae/script";\nexport default defineScript({ name: "Key", params: { key: { type: "secret" } }, run({ params }) { return "got " + params.key.length; } });` },
  ]);
  await engine.rescan();
  const run = engine.run("k", { key: "hunter22" }, "manual");
  const done = await engine.runs.whenDone(run.id);
  expect(done.status).toBe("ok");
  expect(JSON.stringify(engine.runs.get(run.id)!.events)).toContain("got 8");
  expect(engine.store.getRun(run.id)!.params).toEqual({ key: "••••••" });
  expect(JSON.stringify(engine.store.getRun(run.id))).not.toContain("hunter22");
});

test("an agent's question waits in the app, and the answer goes back to it", async () => {
  const { AGENTS } = await import("../src/agents");
  const claude = AGENTS.find((a) => a.id === "claude")!;
  const run = engine.runs.startAgent("p#ask", claude, [process.execPath, "-e", "await Bun.sleep(5000)"], process.cwd(), undefined, "t");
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
  const saved = engine.setPresets("p#ask", [
    { name: " Small ", values: { n: 1 } },
    { name: "small", values: { n: 9 } },
    { name: "", values: {} },
    { name: "Big", values: { n: 100 } },
  ]);
  expect(saved.map((p) => p.name)).toEqual(["Small", "Big"]);
  expect(engine.state().presets["p#ask"]![1]!.values).toEqual({ n: 100 });
  engine.setPresets("p#ask", []);
  expect(engine.state().presets["p#ask"]).toBeUndefined();
});



test("old layouts are reported, and moves.json carries history, schedule and presets to the new ids", async () => {
  const root = mkdtempSync(join(tmpdir(), "yenae-moves-"));
  const ws = join(root, "ws");
  const data = join(root, "data");
  mkdirSync(join(ws, "old/scripts"), { recursive: true });
  writeFileSync(join(ws, "old/package.json"), "{}");
  writeFileSync(join(ws, "old/scripts/a.ts"), `import { defineScript } from "yenae-script";\nexport default defineScript({ name: "A", run() {} });`);
  writeFileSync(join(ws, "loose.ts"), `import { defineScript } from "@yenae/script";\nexport default defineScript({ name: "L", run() {} });`);
  writeFileSync(join(ws, "notes.ts"), `console.log("not a script")`);
  const e = new Engine(data, { workspace: ws, port: 0 }, { examples: false });
  e.start();
  await e.scanning;
  expect(e.state().legacy).toEqual(["loose.ts", "old/"]);

  // What the app remembered under the old id.
  e.store.insertRun({ id: "r1", script: "old/scripts/a.ts", params: {}, source: "manual", status: "ok", exitCode: 0, error: null, startedAt: 1, endedAt: 2 } as any);
  e.store.saveSchedule({ script: "old/scripts/a.ts", every: "1h", params: {}, enabled: false, nextRun: null, lastRunId: null });
  writeFileSync(join(data, "presets.json"), JSON.stringify({ "old/scripts/a.ts": [{ name: "P", values: {} }] }));
  e.stop();

  // An agent converts it and says what moved where.
  rmSync(join(ws, "old"), { recursive: true });
  rmSync(join(ws, "loose.ts"));
  writePackage(ws, "tools", [{ exportAs: "a", file: "a.ts", body: `import { defineScript } from "@yenae/script";\nexport default defineScript({ name: "A", run() {} });` }]);
  writeFileSync(join(ws, ".yenae/moves.json"), JSON.stringify({ "old/scripts/a.ts": "tools#a" }));
  const e2 = new Engine(data, { workspace: ws, port: 0 }, { examples: false });
  e2.start();
  await e2.scanning;
  const st = e2.state();
  expect(st.legacy).toEqual([]);
  expect(st.scripts.map((s) => s.id)).toEqual(["tools#a"]);
  expect(e2.store.listRuns("tools#a", 10).map((r) => r.id)).toEqual(["r1"]);
  expect(st.schedules.map((s) => s.script)).toEqual(["tools#a"]);
  expect(Object.keys(st.presets)).toEqual(["tools#a"]);
  expect(st.moved).toEqual({ "old/scripts/a.ts": "tools#a" });
  expect(require("node:fs").existsSync(join(ws, ".yenae/moves.json"))).toBe(false);
  e2.stop();
}, 60_000);

test.skipIf(process.platform === "win32")("the app chat runs the agent in the scripts folder and continues its session", async () => {
  const bin = mkdtempSync(join(tmpdir(), "yenae-fake-claude-"));
  const log = join(bin, "calls.log");
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nread -r first\necho '{"type":"system","subtype":"init","session_id":"sess-1"}'\necho '{"type":"assistant","message":{"content":[{"type":"text","text":"Done: 3 scripts."}]}}'\necho '{"type":"result","subtype":"success","is_error":false,"result":"Done: 3 scripts.","session_id":"sess-1"}'\n`,
  );
  require("node:fs").chmodSync(join(bin, "claude"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    const first = engine.chat({ harness: "claude" }, "How many scripts do I have?");
    expect((await engine.runs.whenDone(first.run)).status).toBe("ok");
    const second = engine.chat({ harness: "claude" }, "Run the first one", first.conversation);
    expect((await engine.runs.whenDone(second.run)).status).toBe("ok");
    const calls = (await Bun.file(log).text()).trim().split("\n");
    expect(calls[0]).not.toContain("--resume");
    expect(calls[1]).toContain("--resume sess-1");
    expect(calls[1]).toContain("--mcp-config");
    const chats = engine.chats();
    expect(chats.slice(0, 2).map((r) => r.params.task)).toEqual(["Run the first one", "How many scripts do I have?"]);
    expect(chats[0]!.params.conversation).toBe(first.conversation);
    expect(engine.runs.get(second.run)!.events.some((e: any) => e.t === "show" && e.item.markdown === "Done: 3 scripts.")).toBe(true);
    // A follow-up change to a script continues the agent's last session on it.
    const sid = engine.scripts.find((s) => !s.error)!.id;
    expect((await engine.runs.whenDone(engine.editWith(sid, { harness: "claude" }, "Make it faster"))).status).toBe("ok");
    expect((await engine.runs.whenDone(engine.editWith(sid, { harness: "claude" }, "And quieter"))).status).toBe("ok");
    const edits = (await Bun.file(log).text()).trim().split("\n").slice(2);
    expect(edits[0]).not.toContain("--resume");
    expect(edits[1]).toContain("--resume sess-1");
    // The model and effort picked go to the agent.
    expect((await engine.runs.whenDone(engine.editWith(sid, { harness: "claude", model: "opus", effort: "high" }, "Tidy it"))).status).toBe("ok");
    expect((await Bun.file(log).text()).trim().split("\n").at(-1)).toContain("--model opus --effort high");
  } finally {
    process.env.PATH = oldPath;
  }
}, 30_000);

/** An agent whose helper program outlives it, holding on to its output. `after` is what the agent does once that runs. */
async function agentWithHelper(after: string) {
  const { AGENTS } = await import("../src/agents");
  const file = join(mkdtempSync(join(tmpdir(), "yenae-helper-")), "agent.ts");
  writeFileSync(
    file,
    `const helper = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 20000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true, windowsHide: true });
helper.unref();
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "helper " + helper.pid } }));
${after}`,
  );
  return (task: string) => engine.runs.startAgent("p#ask", AGENTS.find((a) => a.id === "codex")!, [process.execPath, file], dir, undefined, task).id;
}
const endHelper = (runId: string) => {
  const pid = /helper (\d+)/.exec(JSON.stringify(engine.store.getRun(runId)!.events))?.[1];
  try {
    if (pid) process.kill(Number(pid));
  } catch {}
};

test("an agent that ends is done, even if a program it started keeps running", async () => {
  const start = await agentWithHelper(`console.log(JSON.stringify({ type: "turn.completed" })); process.exit(0);`);
  const began = Date.now();
  const run = start("Make it faster");
  expect((await engine.runs.whenDone(run)).status).toBe("ok");
  expect(Date.now() - began).toBeLessThan(12_000);
  endHelper(run);
}, 30_000);

test("a change asked for after Stop starts, even if a program the stopped agent started keeps running", async () => {
  const start = await agentWithHelper(`setTimeout(() => {}, 20000);`);
  const first = start("Make it faster");
  await until(() => said(first).length > 0);
  engine.runs.stop(first);
  const second = start("Make it slower");
  await until(() => said(second).length > 0, 12_000);
  expect(engine.store.getRun(first)!.status).toBe("stopped");
  engine.runs.stop(second);
  expect((await engine.runs.whenDone(second)).status).toBe("stopped");
  endHelper(first);
  endHelper(second);
}, 30_000);

test("a change waiting for a stopped agent to end can be stopped too", async () => {
  const start = await agentWithHelper(`setTimeout(() => {}, 20000);`);
  const first = start("Make it faster");
  await until(() => said(first).length > 0);
  engine.runs.stop(first);
  const second = start("Make it slower");
  engine.runs.stop(second);
  const ended = await engine.runs.whenDone(second);
  expect(ended.status).toBe("stopped");
  expect(ended.endedAt! - ended.startedAt).toBeLessThan(1000);
  await engine.runs.whenDone(first);
  endHelper(first);
}, 30_000);

/** A fake agent on PATH (a shell script), with a log of how it was called. */
function fakeAgent(name: string, body: string) {
  const bin = mkdtempSync(join(tmpdir(), `yenae-fake-${name}-`));
  const log = join(bin, "calls.log");
  writeFileSync(join(bin, name), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\n${body}\n`);
  require("node:fs").chmodSync(join(bin, name), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  return { log, bin, restore: () => (process.env.PATH = oldPath) };
}

const until = async (ok: () => boolean, ms = 5000) => {
  for (let i = 0; i < ms / 25 && !ok(); i++) await Bun.sleep(25);
  expect(ok()).toBe(true);
};
const said = (runId: string) => (engine.runs.get(runId)!.events as any[]).filter((e) => e.t === "show").map((e) => e.item.markdown);

test.skipIf(process.platform === "win32")("a message to Claude while it works goes straight in, without stopping it", async () => {
  const fake = fakeAgent(
    "claude",
    `read -r first
echo '{"type":"system","subtype":"init","session_id":"s-live"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Working on it."}]}}'
read -r second
echo "$second" >> ${"${0%/*}"}/second.log
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Got it: blue."}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"Got it: blue.","session_id":"s-live"}'
cat > /dev/null`,
  );
  try {
    const { run } = engine.chat({ harness: "claude" }, "Make a colour picker");
    await until(() => said(run).includes("Working on it."));
    // A chat message while it waits on a question is the answer, not a new reply.
    const answer = engine.runs.askFromAgent(run, { kind: "text", message: "Which shape?" } as any);
    expect(engine.chat({ harness: "claude" }, "Round", run)).toEqual({ run, conversation: run });
    expect(await answer).toBe("Round");
    engine.runs.say(run, "Make it blue");
    expect((await engine.runs.whenDone(run)).status).toBe("ok");
    const second = JSON.parse(await Bun.file(join(fake.bin, "second.log")).text());
    expect(second).toMatchObject({ type: "user", message: { role: "user", content: "Make it blue" } });
    expect((await Bun.file(fake.log).text()).trim().split("\n")).toHaveLength(1); // never restarted
    expect((await Bun.file(fake.log).text())).toContain("--input-format stream-json");
    const ev = engine.store.getRun(run)!.events as any[];
    expect(ev.filter((e) => e.t === "you").map((e) => e.text)).toEqual(["Make it blue"]);
    expect(said(run).at(-1)).toBe("Got it: blue.");
    // Once it's done, there's nobody to tell.
    expect(() => engine.runs.say(run, "and green")).toThrow(/already finished/);
  } finally {
    fake.restore();
  }
}, 30_000);

test.skipIf(process.platform === "win32")("a message to an agent that can't take it live stops it and continues its session with it", async () => {
  const fake = fakeAgent(
    "codex",
    `case "$*" in
  *" resume th-1 "*)
    echo '{"type":"thread.started","thread_id":"th-1"}'
    echo '{"type":"item.completed","item":{"type":"agent_message","text":"Carried on with your note."}}'
    echo '{"type":"turn.completed"}' ;;
  *)
    echo '{"type":"thread.started","thread_id":"th-1"}'
    echo '{"type":"item.completed","item":{"type":"agent_message","text":"Starting."}}'
    exec sleep 30 ;;
esac`,
  );
  try {
    const { run } = engine.chat({ harness: "codex" }, "Make a timer");
    await until(() => said(run).includes("Starting."));
    engine.runs.say(run, "Use minutes, not seconds");
    const done = await engine.runs.whenDone(run);
    expect(done.status).toBe("ok");
    const calls = (await Bun.file(fake.log).text()).trim().split("\n");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatch(/ resume th-1 Read \.yenae\/tasks\/task-.*\.md/);
    const task = calls[1]!.match(/(\.yenae\/tasks\/\S+\.md)/)![1]!;
    expect(await Bun.file(join(engine.settings.workspace, task)).text()).toContain("- Use minutes, not seconds");
    expect(said(run).at(-1)).toBe("Carried on with your note.");
    expect(engine.store.getRun(run)!.params.session).toBe("th-1");
    expect(engine.store.getRun(run)!.error).toBeNull();
  } finally {
    fake.restore();
  }
}, 30_000);

test.skipIf(process.platform === "win32")("a fix asked for during a change goes to the agent making it, and both get done", async () => {
  const fake = fakeAgent(
    "claude",
    `read -r first
echo '{"type":"system","subtype":"init","session_id":"s-fix"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Changing it."}]}}'
read -r second
echo "$second" >> ${"${0%/*}"}/second.log
echo '{"type":"result","subtype":"success","is_error":false,"result":"Changed and fixed.","session_id":"s-fix"}'
cat > /dev/null`,
  );
  try {
    const run = engine.editWith("p#ask", { harness: "claude" }, "Make it faster");
    await until(() => said(run).includes("Changing it."));
    // The agent is waiting on a question: the fix must not be taken as its answer.
    const answer = engine.runs.askFromAgent(run, { kind: "text", message: "Which folder?" } as any);
    expect(engine.editWith("p#ask", { harness: "codex" }, "This run failed. Fix it.")).toBe(run);
    expect(engine.runs.get(run)!.status).toBe("waiting");
    engine.runs.answer(run, (engine.runs.get(run)!.pendingAsk as any).id, "Downloads");
    expect(await answer).toBe("Downloads");
    expect((await engine.runs.whenDone(run)).status).toBe("ok");
    expect(JSON.parse(await Bun.file(join(fake.bin, "second.log")).text()).message.content).toBe("This run failed. Fix it.");
    expect((engine.store.getRun(run)!.events as any[]).filter((e) => e.t === "you").map((e) => e.text)).toEqual(["This run failed. Fix it."]);
    expect(said(run).at(-1)).toBe("Changed and fixed.");
  } finally {
    fake.restore();
  }
}, 30_000);

test.skipIf(process.platform === "win32")("a fix asked for during a change that then fails still gets its turn", async () => {
  const fake = fakeAgent(
    "codex",
    `if [ -f ${"${0%/*}"}/failed ]; then
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"Fixed."}}'
  echo '{"type":"turn.completed"}'
else
  touch ${"${0%/*}"}/failed
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"Starting."}}'
  sleep 1
  echo '{"type":"turn.failed","error":{"message":"Lost the connection."}}'
fi`,
  );
  try {
    const run = engine.editWith("p#ask", { harness: "codex" }, "Make it faster");
    await until(() => said(run).includes("Starting."));
    expect(engine.editWith("p#ask", { harness: "codex" }, "Fix the crash")).toBe(run);
    expect((await engine.runs.whenDone(run)).status).toBe("ok");
    expect(said(run).at(-1)).toBe("Fixed.");
    expect((engine.store.getRun(run)!.events as any[]).filter((e) => e.t === "err").map((e) => e.text)).toEqual(["Lost the connection.\n"]);
  } finally {
    fake.restore();
  }
}, 30_000);

test.skipIf(process.platform === "win32")("a change asked for right after Stop starts once the stopped agent has ended", async () => {
  const fake = fakeAgent(
    "codex",
    `trap '' TERM
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Starting."}}'
i=0; while [ $i -lt 10 ]; do sleep 0.1; i=$((i+1)); done
echo '{"type":"turn.completed"}'`,
  );
  try {
    const first = engine.editWith("p#ask", { harness: "codex" }, "Make it faster");
    await until(() => said(first).includes("Starting."));
    engine.runs.stop(first);
    const second = engine.editWith("p#ask", { harness: "codex" }, "Make it slower");
    expect(second).not.toBe(first);
    await Bun.sleep(400);
    expect(engine.runs.live.has(first)).toBe(true); // still ending, so the second hasn't been started
    expect((await Bun.file(fake.log).text()).trim().split("\n")).toHaveLength(1);
    await engine.runs.whenDone(first);
    expect(engine.store.getRun(first)!.status).toBe("stopped");
    expect((await engine.runs.whenDone(second)).status).toBe("ok");
  } finally {
    fake.restore();
  }
}, 30_000);

/** The task file an agent was started with, from its logged command line. */
const taskOf = async (call: string) => Bun.file(join(engine.settings.workspace, call.match(/(\.yenae\/tasks\/\S+\.md)/)![1]!)).text();

/** A Codex that fails the first time with `error`, then finishes. `thread` is the session it reports. */
const failsOnce = (error: string, thread = `echo '{"type":"thread.started","thread_id":"th-7"}'`) =>
  fakeAgent(
    "codex",
    `if [ -f ${"${0%/*}"}/failed ]; then
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"Finished it."}}'
  echo '{"type":"turn.completed"}'
else
  touch ${"${0%/*}"}/failed
  ${thread}
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"Starting."}}'
  echo '{"type":"turn.failed","error":{"message":"${error}"}}'
fi`,
  );

test.skipIf(process.platform === "win32")("a change that failed carries on in the agent's own session", async () => {
  const fake = failsOnce("You hit your usage limit.");
  try {
    const first = engine.editWith("p#ask", { harness: "codex" }, "Add a sound");
    expect((await engine.runs.whenDone(first)).status).toBe("failed");
    const second = engine.continueAgent(first, { harness: "codex" });
    expect(engine.continueAgent(first, { harness: "codex" })).toBe(second); // pressed twice
    const done = await engine.runs.whenDone(second);
    expect(done).toMatchObject({ status: "ok", script: "p#ask", params: { task: "Add a sound", continues: first, session: "th-7" } });
    const calls = (await Bun.file(fake.log).text()).trim().split("\n");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("resume th-7");
    const task = await taskOf(calls[1]!);
    expect(task).toContain("Task: Add a sound");
    expect(task).toContain("You hit your usage limit.");
    expect(() => engine.continueAgent(second, { harness: "codex" })).toThrow(/already finished/);
  } finally {
    fake.restore();
  }
}, 30_000);

test.skipIf(process.platform === "win32")("another agent can carry on, and one whose session is gone starts a new one", async () => {
  const fake = failsOnce("No conversation found with session ID: th-7");
  const claude = fakeAgent("claude", `read -r first\nprintf '%s\\n' "$first" > ${"${0%/*}"}/first.log\necho '{"type":"result","subtype":"error","is_error":true,"result":"Not logged in","session_id":"s-9"}'`);
  try {
    const { run, conversation } = engine.chat({ harness: "codex" }, "Tidy my scripts");
    await engine.runs.whenDone(run);
    const other = engine.continueAgent(run, { harness: "claude" });
    expect((await engine.runs.whenDone(other)).status).toBe("failed");
    expect(await Bun.file(claude.log).text()).not.toContain("--resume");
    expect(JSON.parse(await Bun.file(join(claude.bin, "first.log")).text()).message.content).toContain("Tidy my scripts");
    const back = engine.continueAgent(other, { harness: "codex" });
    expect(await engine.runs.whenDone(back)).toMatchObject({ status: "ok", params: { conversation, continues: other } });
    expect((await Bun.file(fake.log).text()).trim().split("\n")[1]).not.toContain("resume");
  } finally {
    claude.restore();
    fake.restore();
  }
}, 30_000);

test.skipIf(process.platform === "win32")("a stopped new script carries on as a new script, with what the person added", async () => {
  const fake = fakeAgent(
    "claude",
    `IFS= read -r first
printf '%s\\n' "$first" >> ${"${0%/*}"}/first.log
echo '{"type":"system","subtype":"init","session_id":"s-new"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Working on it."}]}}'
exec sleep 30`,
  );
  try {
    const { run } = await engine.newScript("Water reminder", { harness: "claude" });
    await until(() => said(run!).includes("Working on it."));
    // Known before it ends, so it survives the app closing.
    expect(engine.store.getRun(run!)!.params.session).toBe("s-new");
    engine.runs.say(run!, "Every hour");
    engine.runs.stop(run!);
    expect((await engine.runs.whenDone(run!)).status).toBe("stopped");
    const next = engine.continueAgent(run!, { harness: "claude" });
    await until(() => said(next).includes("Working on it."));
    engine.runs.stop(next);
    expect(engine.continueAgent(run!, { harness: "claude" })).toBe(next); // stopping: not started again
    await engine.runs.whenDone(next);
    expect((await Bun.file(fake.log).text()).trim().split("\n")[1]).toContain("--resume s-new");
    const prompt = JSON.parse((await Bun.file(join(fake.bin, "first.log")).text()).trim().split("\n")[1]!).message.content;
    expect(prompt).toContain("It holds a placeholder");
    expect(prompt).toContain("the person stopped it");
    expect(prompt).toContain("- Every hour");
    // Something else being changed there isn't this work carried on.
    const { script } = engine.store.getRun(run!)!;
    const newer = engine.editWith(script, { harness: "claude" }, "Make it blue");
    expect(() => engine.continueAgent(next, { harness: "claude" })).toThrow(/busy/);
    engine.runs.stop(newer);
    await engine.runs.whenDone(newer);
  } finally {
    fake.restore();
  }
}, 30_000);

test("a message while it waits on a question is the answer", async () => {
  const { AGENTS } = await import("../src/agents");
  const claude = AGENTS.find((a) => a.id === "claude")!;
  const run = engine.runs.startAgent("p#ask", claude, [process.execPath, "-e", "await Bun.sleep(3000)"], process.cwd(), undefined, "x");
  const answer = engine.runs.askFromAgent(run.id, { type: "text", label: "Which folder?" } as any);
  engine.runs.say(run.id, "Downloads");
  expect(await answer).toBe("Downloads");
  engine.runs.stop(run.id);
  await engine.runs.whenDone(run.id);
}, 30_000);

test("a script opens a window: its view is built, state and api calls flow, and closing it ends the run", async () => {
  const ws = engine.settings.workspace;
  writePackage(ws, "win", [
    {
      exportAs: "default",
      file: "win.ts",
      body: `import { defineScript, window } from "@yenae/script";
import { Counter } from "./counter";
export default defineScript({
  name: "Win", icon: "timer",
  async run() {
    let count = 0;
    const win = await window({ view: Counter, size: [200, 100], onTop: true, state: { count }, api: { add: (n: number) => { count += n; win.set({ state: { count } }); return count; } } });
    win.on("ping", (d) => console.log("ping", d));
    await win.closed;
    console.log("closed at", count);
  },
});`,
    },
  ]);
  writeFileSync(
    join(ws, "win/src/scripts/counter.tsx"),
    `import { useScript, Button } from "@yenae/script/view";\nexport function Counter() { const { state, api } = useScript<{ count: number }>(); return <Button className="text-xl" onClick={() => api.add(1)}>{state.count}</Button>; }\n`,
  );
  await engine.rescan();
  // A stand-in for the app's shell: records what the engine asks of it and answers.
  const sent: any[] = [];
  // The window opening is answered late, after the view has already called the script.
  let openReply: (() => void) | undefined;
  engine.ui.attach((msg) => {
    sent.push(msg);
    if (!("req" in msg)) return;
    const reply = () => engine.ui.fromShell({ t: "reply", req: msg.req });
    if ((msg as any).op === "window.open") openReply = reply;
    else queueMicrotask(reply);
  });
  try {
    const run = engine.run("win", {}, "manual");
    const until = async (ok: () => boolean, ms = 30_000) => {
      const end = Date.now() + ms;
      while (!ok() && Date.now() < end) await Bun.sleep(50);
      return ok();
    };
    expect(await until(() => sent.some((m) => m.op === "window.open"))).toBe(true);
    const open = sent.find((m) => m.op === "window.open");
    // The view calls the script's api even before the script has its window handle.
    engine.ui.fromShell({ t: "view", label: open.label, msg: { kind: "call", id: 1, name: "add", data: 2 } });
    await Bun.sleep(100);
    openReply!();
    expect(await until(() => !!(engine.runs.live.get(run.id) as any)?.windows)).toBe(true);
    expect(open.options).toMatchObject({ title: "Win", size: [200, 100], onTop: true });
    expect(open.init.state).toEqual({ count: 0 });
    const fs = require("node:fs");
    expect(fs.readFileSync(join(open.dir, open.entry), "utf8")).toContain("importmap");
    expect(fs.readFileSync(join(open.dir, "_theme.css"), "utf8")).toContain("text-xl");
    // The shell learns whose window it is, to remember where the person keeps it.
    expect(open.widget).toEqual({ key: "win|w1", name: "Win", quiet: false });
    // The app lists the run's window, and can bring it forward.
    expect((engine.runs.live.get(run.id) as any).windows).toEqual([{ label: open.label, title: "Win" }]);
    engine.ui.show(open.label);
    expect(sent.some((m) => m.op === "window.focus" && m.label === open.label)).toBe(true);
    // The view calls the script's api: the reply and the new state come back.
    expect(await until(() => sent.some((m) => m.op === "window.send" && m.msg.kind === "reply"))).toBe(true);
    expect(sent.find((m) => m.op === "window.send" && m.msg.kind === "reply").msg).toMatchObject({ call: 1, value: 2 });
    expect(sent.some((m) => m.op === "window.send" && m.msg.kind === "state" && m.msg.state.count === 2)).toBe(true);
    engine.ui.fromShell({ t: "view", label: open.label, msg: { kind: "emit", name: "ping", data: "pong" } });
    await Bun.sleep(200);
    // The person closes the window: the run ends.
    engine.ui.fromShell({ t: "closed", label: open.label });
    const done = await engine.runs.whenDone(run.id);
    expect(done.status).toBe("ok");
    const out = engine.store.getRun(run.id)!.events.filter((e) => e.t === "out").map((e: any) => e.text).join("");
    expect(out).toContain("ping pong");
    expect(out).toContain("closed at 2");
    const notes = engine.store.getRun(run.id)!.events.filter((e) => e.t === "sys").map((e: any) => e.text);
    expect(notes).toContain("Opened the window “Win”.");
    expect(notes).toContain("The window “Win” was closed.");
    expect(engine.ui.labels(run.id)).toEqual([]);
  } finally {
    engine.ui.attach(undefined as any);
  }
}, 120_000);

test("a runInBackground window only hides when closed: the run keeps going until stopped", async () => {
  const ws = engine.settings.workspace;
  writePackage(ws, "bg", [
    {
      exportAs: "default",
      file: "bg.ts",
      body: `import { defineScript, window } from "@yenae/script";
export default defineScript({
  name: "Bg",
  async run() {
    const win = await window({ html: "./bg.html", runInBackground: true });
    const t = setInterval(() => { if (!win.visible) { console.log("hidden, still running"); clearInterval(t); } }, 50);
    await win.closed;
    console.log("closed");
  },
});`,
    },
  ]);
  writeFileSync(join(ws, "bg/src/scripts/bg.html"), "<p>hi</p>");
  await engine.rescan();
  const sent: any[] = [];
  engine.ui.attach((msg) => {
    sent.push(msg);
    if ("req" in msg) queueMicrotask(() => engine.ui.fromShell({ t: "reply", req: msg.req }));
  });
  try {
    const run = engine.run("bg", {}, "manual");
    const until = async (ok: () => boolean, ms = 30_000) => {
      const end = Date.now() + ms;
      while (!ok() && Date.now() < end) await Bun.sleep(50);
      return ok();
    };
    expect(await until(() => sent.some((m) => m.op === "window.open"))).toBe(true);
    const open = sent.find((m) => m.op === "window.open");
    expect(open.options.runInBackground).toBe(true);
    // The person closes it: the app only hides it, and the run goes on.
    engine.ui.fromShell({ t: "hidden", label: open.label });
    await Bun.sleep(1000);
    expect(engine.runs.live.has(run.id)).toBe(true);
    expect(engine.ui.windows(run.id)).toEqual([{ label: open.label, title: "Bg", hidden: true }]);
    // Picking it in the app brings it back.
    engine.ui.show(open.label);
    expect((engine.runs.live.get(run.id) as any).windows).toEqual([{ label: open.label, title: "Bg" }]);
    // So does picking it in the widgets panel, where the shell shows it by itself.
    engine.ui.fromShell({ t: "hidden", label: open.label });
    engine.ui.fromShell({ t: "shown", label: open.label });
    expect(engine.ui.windows(run.id)).toEqual([{ label: open.label, title: "Bg" }]);
    engine.runs.stop(run.id);
    await engine.runs.whenDone(run.id);
    const out = engine.store.getRun(run.id)!.events.filter((e) => e.t === "out").map((e: any) => e.text).join("");
    expect(out).toContain("hidden, still running");
    expect(out).not.toContain("closed");
    const notes = engine.store.getRun(run.id)!.events.filter((e) => e.t === "sys").map((e: any) => e.text);
    expect(notes).toContain("The window “Bg” was closed. The script keeps running in the background.");

    expect(engine.ui.labels(run.id)).toEqual([]);
  } finally {
    engine.ui.attach(undefined as any);
  }
}, 120_000);

test("a script reads and copies the clipboard through the app; the history keeps only the length", async () => {
  const ws = engine.settings.workspace;
  writePackage(ws, "clip", [
    {
      exportAs: "default",
      file: "clip.ts",
      body: `import { defineScript, clipboard } from "@yenae/script";
export default defineScript({
  name: "Clip",
  async run() {
    const before = await clipboard();
    await clipboard({ text: before.toUpperCase() + "!" });
    return "had " + before;
  },
});`,
    },
  ]);
  await engine.rescan();
  let board = "hello";
  const sent: any[] = [];
  engine.ui.attach((msg) => {
    sent.push(msg);
    if (msg.op !== "clipboard") return;
    const value = msg.text === undefined ? board : null;
    if (msg.text !== undefined) board = msg.text;
    queueMicrotask(() => engine.ui.fromShell({ t: "reply", req: msg.req, value }));
  });
  try {
    const run = engine.run("clip", {}, "manual");
    const done = await engine.runs.whenDone(run.id);
    expect(done.status).toBe("ok");
    expect(board).toBe("HELLO!");
    const events = engine.store.getRun(run.id)!.events;
    expect(JSON.stringify(events)).toContain("had hello");
    const notes = events.filter((e) => e.t === "sys").map((e: any) => e.text);
    expect(notes).toContain("Read the clipboard.");
    expect(notes).toContain("Copied 6 characters to the clipboard.");
    expect(JSON.stringify(notes)).not.toContain("HELLO!");
  } finally {
    engine.ui.attach(undefined as any);
  }
}, 60_000);

test("without the app, opening a window fails with a plain message", async () => {
  const run = engine.run("win", {}, "manual");
  const done = await engine.runs.whenDone(run.id);
  expect(done.status).toBe("failed");
  expect(JSON.stringify(engine.store.getRun(run.id)!.events)).toContain("need the Yenae Script app");
}, 30_000);

test("scripts on the old API are marked, and say how to update them", async () => {
  const ws = engine.settings.workspace;
  writePackage(ws, "old", [
    { exportAs: "builders", file: "builders.ts", body: `import { defineScript, text } from "@yenae/script";\nexport default defineScript({ name: "B", params: { a: text() }, run() {} });` },
  ]);
  writePackage(ws, "old2", [
    { exportAs: "default", file: "calls.ts", body: `import { defineScript, ask } from "@yenae/script";\nexport default defineScript({ name: "C", async run() { await ask.text("Name?"); } });` },
  ]);
  await engine.rescan();
  const old = engine.script("old");
  expect(old.error).toContain("old Yenae Script API");
  expect(old.error).toContain("AGENTS.md");
  expect(engine.script("old2").oldApi).toBe(true);
  expect(engine.state().oldApi).toEqual(expect.arrayContaining(["old", "old2"]));
  expect(engine.script("p#ask").oldApi).toBeUndefined();
  rmSync(join(ws, "old"), { recursive: true, force: true });
  rmSync(join(ws, "old2"), { recursive: true, force: true });
  await engine.rescan();
}, 60_000);

test("an always-on script starts, starts again when it ends, and Stop turns it off", async () => {
  const ws = engine.settings.workspace;
  writePackage(ws, "on", [
    { exportAs: "default", file: "on.ts", body: `import { defineScript } from "@yenae/script";\nexport default defineScript({ name: "On", async run() { await Bun.sleep(Number(process.env.ON_MS ?? 200)); } });` },
  ]);
  await engine.rescan();
  const runsOf = () => engine.store.listRuns("on", 50).filter((r) => r.source === "always");
  engine.setAlwaysOn("on", true);
  expect(engine.state().alwaysOn).toContain("on");
  expect(engine.runs.isRunning("on")).toBe(true);
  // It ends quickly, so it starts again after a short wait.
  const until = async (ok: () => boolean, ms = 15_000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await Bun.sleep(100);
    return ok();
  };
  expect(await until(() => runsOf().length >= 2)).toBe(true);
  // The person pressing Stop turns it off.
  expect(await until(() => engine.runs.isRunning("on"))).toBe(true);
  const live = [...engine.runs.live.values()].find((r) => r.script === "on")!;
  engine.runs.stop(live.id);
  expect(await until(() => !engine.state().alwaysOn.includes("on"), 5000)).toBe(true);
  const count = runsOf().length;
  await Bun.sleep(1500);
  expect(runsOf().length).toBe(count);
}, 40_000);

test("a run gets only the fields its script has now (a dropped field's saved value isn't passed on)", async () => {
  const run = engine.run("p#ask", { n: 3, message: "Hello" }, "manual");
  expect(run.params).toEqual({ n: 3 });
  engine.runs.stop(run.id);
  await engine.runs.whenDone(run.id);
});
