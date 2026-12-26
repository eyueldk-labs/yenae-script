import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine";
import { writePackage } from "../src/workspace";

let dir: string;
let engine: Engine;

const script = (name: string, run: string) => ({
  exportAs: name,
  file: `${name}.ts`,
  body: `import { defineScript } from "@yenae/script";
import { spawn } from "node:child_process";
export default defineScript({ name: "${name}", async run() { ${run} } });`,
});

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "yenae-stop-"));
  const ws = join(dir, "ws");
  engine = new Engine(join(dir, "data"), { workspace: ws, port: 0 }, { examples: false });
  engine.start();
  await engine.scanning;
  const forever = "await new Promise((r) => setTimeout(r, 60000));";
  const helper = (options: string) => `const p = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], ${options}); console.log("up", p.pid); ${forever}`;
  writePackage(ws, "s", [
    script("plain", `console.log("up", process.pid); ${forever}`),
    script("helper", helper(`{ stdio: ["ignore", "inherit", "inherit"] }`)),
    // As when a program is opened through a launcher that is gone again right after.
    script(
      "opened",
      `spawn(process.execPath, ["-e", ${JSON.stringify(
        `const p = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true }); p.unref(); console.log("up", p.pid);`,
      )}], { stdio: ["ignore", "inherit", "inherit"] }); ${forever}`,
    ),
  ]);
  await engine.rescan();
}, 60_000);

afterAll(async () => {
  engine.stop();
  await Bun.sleep(200);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {}
});

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Starts a script, waits until it is going, and stops it. */
async function stopped(name: string) {
  const { id } = engine.run(`s#${name}`, {}, "manual");
  const pid = () => Number(/up (\d+)/.exec(JSON.stringify(engine.runs.get(id)!.events))?.[1]);
  while (!pid()) await Bun.sleep(10);
  if (name === "opened") await Bun.sleep(300); // Its launcher ends first.
  const began = performance.now();
  engine.runs.stop(id);
  const run = await engine.runs.whenDone(id);
  const took = performance.now() - began;
  console.log(`${name}: stopped in ${Math.round(took)} ms`);
  expect(run.status).toBe("stopped");
  return { took, pid: pid() };
}

test("Stop ends a script at once", async () => {
  await stopped("plain"); // The first one on a machine can wait for a virus scan.
  expect((await stopped("plain")).took).toBeLessThan(500);
}, 30_000);

test("Stop ends what the script started too", async () => {
  const { took, pid } = await stopped("helper");
  expect(took).toBeLessThan(500);
  for (const end = Date.now() + 3000; alive(pid) && Date.now() < end; ) await Bun.sleep(20);
  expect(alive(pid)).toBe(false);
}, 30_000);

test("Stop doesn't wait for a program the script opened to be closed", async () => {
  const { took, pid } = await stopped("opened");
  try {
    expect(took).toBeLessThan(1000);
  } finally {
    if (alive(pid)) process.kill(pid);
  }
}, 30_000);

test("Stop doesn't wait for a script's packages to be installed", async () => {
  const path = join(engine.settings.workspace, "s/package.json");
  const before = readFileSync(path, "utf8");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(before), scripts: { preinstall: `bun -e "setTimeout(() => {}, 4000)"` } }));
  try {
    const { id } = engine.run("s#plain", {}, "manual");
    while (!JSON.stringify(engine.runs.get(id)!.events).includes("Installing")) await Bun.sleep(10);
    engine.runs.stop(id);
    const run = await engine.runs.whenDone(id);
    expect(run.status).toBe("stopped");
    expect(run.endedAt! - run.startedAt).toBeLessThan(1000);
  } finally {
    writeFileSync(path, before);
  }
}, 30_000);

test("a script that is stopping says so until it has ended", async () => {
  const { id } = engine.run("s#plain", {}, "manual");
  const told: unknown[] = [];
  const off = engine.runs.on((m) => m.type === "run" && m.run.id === id && told.push([m.run.status, m.run.stopping ?? false]));
  while (!engine.runs.get(id)!.events.length) await Bun.sleep(10);
  engine.runs.stop(id);
  await engine.runs.whenDone(id);
  off();
  expect(told).toEqual([["running", true], ["stopped", false]]);
}, 30_000);
