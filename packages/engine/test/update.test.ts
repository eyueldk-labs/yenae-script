import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine";
import type { ToShell } from "../src/ui";
import { writePackage } from "../src/workspace";

/** An update, as the app does it: the running engine hands over, stops, and a new one starts. */
let dir: string;
let engine: Engine;
let shell: ReturnType<typeof fakeShell>;

/** Stands in for the app's shell: records what engines ask of it, and answers. */
function fakeShell() {
  const sent: ToShell[] = [];
  const refuse = new Map<string, string>();
  const ignore = new Set<string>();
  return {
    sent,
    refuse,
    ignore,
    find: <Op extends ToShell["op"]>(op: Op) => sent.findLast((m): m is Extract<ToShell, { op: Op }> => m.op === op),
    attach(e: Engine) {
      e.ui.attach((msg) => {
        sent.push(msg);
        if ("req" in msg && !ignore.has(msg.op)) queueMicrotask(() => e.ui.fromShell({ t: "reply", req: msg.req, error: refuse.get(msg.op) }));
      });
    },
  };
}

function newEngine() {
  const e = new Engine(join(dir, "data"), { workspace: join(dir, "ws"), port: 0 }, { examples: false });
  shell.attach(e);
  return e;
}

async function update(meanwhile: () => unknown = () => {}, places = {}) {
  await engine.handOver(places);
  engine.stop();
  await meanwhile();
  engine = newEngine();
  await engine.adopt();
  engine.start();
  await engine.scanning;
}

async function until(ok: () => unknown, ms = 20_000) {
  for (const end = Date.now() + ms; !ok(); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`never: ${ok}`);
}

const live = (id: string) => engine.runs.live.get(id);
const printed = (id: string) => (engine.runs.get(id)?.events ?? []).flatMap((e) => (e.t === "out" ? [e.text] : [])).join("");

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "yenae-update-"));
  shell = fakeShell();
  engine = newEngine();
  engine.start();
  await engine.scanning;
  const script = (name: string, sdk: string, run: string) => ({
    exportAs: name,
    file: `${name}.ts`,
    body: `import { defineScript${sdk} } from "@yenae/script";\nexport default defineScript({ name: "${name}", async run() { ${run} } });`,
  });
  writePackage(join(dir, "ws"), "u", [
    script("count", "", `for (let i = 1; i <= 40; i++) { console.log("tick " + i + "."); await Bun.sleep(50); }`),
    script("quick", ", ask", `await ask({ type: "boolean", label: "Go?" }); console.log("bye"); await Bun.sleep(300);`),
    script("asks", ", ask", `const a = await ask({ type: "text", label: "Name?" }); console.log("hi " + a);`),
    script(
      "win",
      ", window, tray, hotkey",
      `const w = await window({ html: "./w.html", title: "One", size: [300, 200], state: { n: 1 }, api: { add: (n: number) => n + 1 } });
       w.set({ title: "Two", state: { n: 2 } });
       const t = await tray({ tooltip: "Old tip" }); t.set({ tooltip: "New tip" });
       await hotkey({ keys: "Ctrl+Alt+P", onPress: () => console.log("pressed") });
       console.log("ready"); await w.closed; console.log("window closed"); process.exit(0);`,
    ),
    script("forever", "", `for (;;) await Bun.sleep(1000);`),
  ]);
  writeFileSync(join(dir, "ws/u/src/scripts/w.html"), "<p>hi</p>");
  await engine.rescan();
  expect(engine.scripts.filter((s) => s.error)).toEqual([]);
}, 60_000);

beforeEach(() => {
  shell.refuse.clear();
});

afterAll(async () => {
  engine.stop();
  await Bun.sleep(300);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {}
});

test("a script runs through two updates without missing a line, and its history is whole", async () => {
  const { id } = engine.run("u#count", {}, "manual");
  await until(() => printed(id).includes("tick 3."));
  expect(engine.busy()).toEqual({ busy: false });
  await update(() => Bun.sleep(400));
  expect(live(id)?.status).toBe("running");
  await update();
  const done = await engine.runs.whenDone(id);
  expect(done).toMatchObject({ status: "ok", error: null });
  expect([...(printed(id).match(/tick \d+/g) ?? [])]).toEqual(Array.from({ length: 40 }, (_, i) => `tick ${i + 1}`));
}, 60_000);

test("a question stays open through an update, and its answer reaches the script", async () => {
  const { id } = engine.run("u#asks", {}, "manual");
  await until(() => live(id)?.pendingAsk);
  await update();
  expect(live(id)?.status).toBe("waiting");
  engine.runs.answer(id, live(id)!.pendingAsk!.id, "Ada");
  expect((await engine.runs.whenDone(id)).status).toBe("ok");
  expect(printed(id)).toContain("hi Ada");
}, 60_000);

test("a script that ends while no engine is up is finished by the next one", async () => {
  const { id } = engine.run("u#quick", {}, "manual");
  await until(() => live(id)?.pendingAsk);
  engine.runs.answer(id, live(id)!.pendingAsk!.id, true);
  await until(() => printed(id).includes("bye"));
  await update(() => Bun.sleep(1500));
  expect((await engine.runs.whenDone(id)).status).toBe("ok");
}, 60_000);

test("windows, tray icons and hotkeys come back as they were, and still reach the script", async () => {
  const { id } = engine.run("u#win", {}, "manual");
  await until(() => printed(id).includes("ready"));
  const { label } = shell.find("window.open")!;
  shell.sent.length = 0;
  const place = { x: 10, y: 20, width: 333, height: 222, minimized: false, maximized: false };
  await update(undefined, { [label]: place });
  await until(() => shell.find("window.open") && shell.find("tray.open") && shell.find("hotkey.open"));
  expect(shell.find("window.open")).toMatchObject({ restore: true, label, place, options: { title: "Two", visible: true }, init: { state: { n: 2 } } });
  expect(shell.find("tray.open")).toMatchObject({ restore: true, tooltip: "New tip" });
  expect(shell.find("hotkey.open")).toMatchObject({ restore: true, keys: "Ctrl+Alt+P" });
  expect(live(id)?.windows).toEqual([{ label, title: "Two" }]);

  engine.ui.fromShell({ t: "hotkey", label: shell.find("hotkey.open")!.label });
  await until(() => printed(id).includes("pressed"));
  engine.ui.fromShell({ t: "view", label, msg: { kind: "call", id: 7, name: "add", data: 2 } });
  await until(() => shell.find("window.send")?.msg.kind === "reply");
  expect(shell.find("window.send")!.msg).toMatchObject({ call: 7, value: 3 });
  engine.ui.fromShell({ t: "closed", label });
  await engine.runs.whenDone(id);
  expect(printed(id)).toContain("window closed");
}, 60_000);

test("a window still opening when the update comes opens once, and its script carries on", async () => {
  shell.ignore.add("window.open");
  shell.sent.length = 0;
  const { id } = engine.run("u#win", {}, "manual");
  await until(() => shell.find("window.open"));
  const before = shell.sent.length;
  await update(() => shell.ignore.clear());
  await until(() => printed(id).includes("ready"));
  const opened = shell.sent.slice(before).filter((m) => m.op === "window.open");
  expect(opened).toMatchObject([{ restore: true }]);
  engine.ui.fromShell({ t: "closed", label: shell.find("window.open")!.label });
  await engine.runs.whenDone(id);
}, 60_000);

test("a window that can't come back counts as closed, so its script doesn't wait for it forever", async () => {
  const { id } = engine.run("u#win", {}, "manual");
  await until(() => printed(id).includes("ready"));
  shell.refuse.set("window.open", "no room");
  await update();
  await engine.runs.whenDone(id);
  expect(printed(id)).toContain("window closed");
  expect(JSON.stringify(engine.runs.get(id)!.events)).toContain("Couldn't bring back the window “One” after the update: no room");
}, 60_000);

test("Stop works on a script from before the update, and always-on still restarts it", async () => {
  engine.setAlwaysOn("u#forever", true);
  const first = [...engine.runs.live.values()].find((r) => r.script === "u#forever")!;
  await until(() => !engine.busy().busy);
  await update();
  expect(engine.runs.isRunning("u#forever")).toBe(true);
  expect(live(first.id)).toBeDefined();
  engine.runs.stop(first.id);
  expect((await engine.runs.whenDone(first.id)).status).toBe("stopped");
  await until(() => engine.alwaysOnScripts().length === 0);
}, 60_000);

test("if the new version crashes as it takes over, the one after still gets the scripts", async () => {
  const { id } = engine.run("u#asks", {}, "manual");
  await until(() => live(id)?.pendingAsk);
  await engine.handOver();
  engine.stop();
  const crashing = Bun.spawn([process.execPath, "-e", `
    import { Engine } from ${JSON.stringify(join(import.meta.dir, "../src/engine.ts"))};
    const e = new Engine(${JSON.stringify(join(dir, "data"))}, { workspace: ${JSON.stringify(join(dir, "ws"))}, port: 0 }, { examples: false });
    await e.adopt();
    // Its own handover failing first changes nothing.
    await e.runs.hosts.pause();
    e.runs.hosts.resume();
    console.log("live", e.runs.live.size);
    process.kill(process.pid, "SIGKILL");`], { stdout: "pipe" });
  expect(await new Response(crashing.stdout).text()).toContain("live 1");
  await crashing.exited;
  engine = newEngine();
  await engine.adopt();
  engine.start();
  await engine.scanning;
  engine.runs.answer(id, live(id)!.pendingAsk!.id, "Bo");
  await engine.runs.whenDone(id);
  expect(printed(id)).toContain("hi Bo");
}, 60_000);

test("without a handover (the app quits or crashes), its scripts end", async () => {
  const pidFile = join(dir, "pid");
  mkdirSync(join(dir, "crash"));
  const crashing = Bun.spawn([process.execPath, "-e", `
    import { Hosts } from ${JSON.stringify(join(import.meta.dir, "../src/hosts.ts"))};
    const h = new Hosts(${JSON.stringify(join(dir, "crash"))}, { adopt: () => [], message: (m) => { if (m.t === "exit") console.log(m); } });
    await h.spawn("r", ${JSON.stringify(join(dir, "ws/u/src/scripts/pid.ts"))}, ${JSON.stringify(dir)}, {});
    for (;;) { if (await Bun.file(${JSON.stringify(pidFile)}).exists()) break; await Bun.sleep(20); }
    process.kill(process.pid, "SIGKILL");`], { stdout: "inherit" });
  writeFileSync(join(dir, "ws/u/src/scripts/pid.ts"), `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid)); await Bun.sleep(60_000);`);
  await crashing.exited;
  const pid = Number(await Bun.file(pidFile).text());
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 15_000);
}, 60_000);
