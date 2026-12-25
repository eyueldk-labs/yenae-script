/**
 * Holds running scripts, so they outlive the engine during an update:
 *
 *   bun host.js <data dir> <id>
 *
 * The engine starts it on its own (it isn't the engine's child in any way that ends it) and
 * asks it to start scripts; it passes on what they print and say. Before an update the
 * engine leaves its notes on the runs here (`hold`) and goes. The scripts keep going, what
 * they say is kept, and the next engine picks both up.
 *
 * Without such notes, the engine going means the app quit or crashed: the scripts end too.
 */
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { Subprocess } from "bun";
import type { FromHost, HostRecord, RunMessage, ToHost } from "./protocol";
import { onLines } from "./lines";

/** How long scripts go on without an app, if an update never brings it back. */
const HOLD_MS = Number(process.env.YENAE_HOLD_MS ?? 10 * 60_000);
/** Printed text kept for the next engine; it shows no more than this anyway (MAX_TEXT in runs.ts). */
const MAX_KEPT = 4_000_000;

const [dataDir, id] = process.argv.slice(2);
if (!dataDir || !id) {
  console.error("usage: host <data dir> <id>");
  process.exit(2);
}
const hostsDir = join(dataDir, "hosts");
const recordPath = join(hostsDir, `${id}.json`);
const token = crypto.randomUUID();

const procs = new Map<string, Subprocess>();
let engine: Socket | null = null;
/** The last engine's notes; set from `hold` until the engine that took over has settled. */
let saved: { notes: unknown } | null = null;
/** Whether the current engine has settled: if its own handover fails, its notes are for nobody. */
let settled = true;
/** What scripts said since those notes, or since `pause`. */
let kept: RunMessage[] = [];
let keptText = 0;
/** Where in `kept` the current engine paused; null while it listens. */
let pausedAt: number | null = null;
let holdTimer: Timer | undefined;
let quitting = false;

const send = (msg: FromHost) => engine?.write(JSON.stringify(msg) + "\n");

function said(msg: RunMessage) {
  if (saved || pausedAt !== null) {
    if (msg.t === "out") keptText += msg.text.length;
    if (msg.t !== "out" || keptText <= MAX_KEPT) kept.push(msg);
  }
  if (pausedAt === null) send(msg);
}

function keepFrom(index: number) {
  kept = kept.slice(index);
  keptText = kept.reduce((n, m) => n + (m.t === "out" ? m.text.length : 0), 0);
}

/** Drops the last engine's notes and what was kept since: the current engine needs no fallback. */
function forget() {
  saved = null;
  keepFrom(kept.length);
}

async function spawn({ run, cmd, cwd, env }: Extract<ToHost, { t: "spawn" }>) {
  let done = false;
  let proc: Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(cmd, {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      serialization: "json",
      windowsHide: true,
      env: { ...process.env, ...env },
      ipc(msg) {
        said({ t: "ipc", run, msg });
        // run() finished. Give stray timers a moment, then end the process.
        if (msg.t === "done") {
          done = true;
          setTimeout(() => proc.kill(), 3000).unref();
        }
      },
    });
  } catch (e) {
    said({ t: "ipc", run, msg: { t: "error", message: e instanceof Error ? e.message : String(e) } });
    said({ t: "exit", run, code: 1 });
    return;
  }
  procs.set(run, proc);
  const pump = async (from: ReadableStream<Uint8Array>, stream: "out" | "err") => {
    const decoder = new TextDecoder();
    for await (const chunk of from) said({ t: "out", run, stream, text: decoder.decode(chunk, { stream: true }) });
  };
  await Promise.all([pump(proc.stdout, "out"), pump(proc.stderr, "err")]);
  const code = await proc.exited;
  procs.delete(run);
  said({ t: "exit", run, code: done ? 0 : code });
}

/** Stops a script and anything it started. */
function killTree(proc: Subprocess) {
  if (process.platform === "win32") {
    // Kills child processes too; proc.kill() alone would leave them running.
    Bun.spawn(["taskkill", "/pid", String(proc.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore", windowsHide: true });
  } else {
    proc.kill("SIGTERM");
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }, 3000).unref();
  }
}

async function quit() {
  if (quitting) return;
  quitting = true;
  rmSync(recordPath, { force: true });
  const live = [...procs.values()];
  live.forEach(killTree);
  await Promise.race([Promise.all(live.map((p) => p.exited)), Bun.sleep(5000)]);
  process.exit(0);
}

function handle(msg: ToHost) {
  switch (msg.t) {
    case "spawn":
      if (!quitting) spawn(msg);
      break;
    case "send":
      try {
        procs.get(msg.run)?.send(msg.msg);
      } catch {} // It just ended; its exit is on the way.
      break;
    case "kill": {
      const proc = procs.get(msg.run);
      if (proc) killTree(proc);
      break;
    }
    case "pause":
      pausedAt = kept.length;
      send({ t: "paused" });
      break;
    case "hold":
      keepFrom(pausedAt ?? kept.length);
      pausedAt = 0;
      saved = { notes: msg.saved };
      send({ t: "held" });
      break;
    case "resume": {
      const missed = kept.slice(pausedAt ?? kept.length);
      pausedAt = null;
      if (settled) forget();
      missed.forEach(send);
      break;
    }
    case "settled":
      settled = true;
      if (pausedAt === null) forget();
      break;
    case "quit":
      quit();
      break;
  }
}

function attach(socket: Socket) {
  engine?.destroy();
  engine = socket;
  clearTimeout(holdTimer);
  pausedAt = null;
  settled = !saved;
  send({ t: "welcome", saved: saved?.notes ?? null });
  kept.forEach(send);
}

function engineGone() {
  engine = null;
  if (!saved) return quit();
  holdTimer = setTimeout(quit, HOLD_MS);
}

const server = createServer((socket) => {
  socket.setNoDelay(true);
  socket.on("error", () => {});
  socket.on("close", () => {
    if (socket === engine) engineGone();
  });
  onLines(socket, (line) => {
    const msg: ToHost = JSON.parse(line);
    if (socket === engine) handle(msg);
    else if (msg.t === "hello" && msg.token === token) attach(socket);
    else socket.destroy();
  });
});

process.on("uncaughtException", (e) => {
  try {
    appendFileSync(join(dataDir, "engine.log"), `scripts' host: ${e.stack ?? e}\n`);
  } catch {}
});
process.on("SIGTERM", quit);
process.on("SIGINT", quit);

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const record: HostRecord = { pid: process.pid, port: address.port, token };
  mkdirSync(hostsDir, { recursive: true });
  writeFileSync(`${recordPath}.tmp`, JSON.stringify(record), { mode: 0o600 });
  renameSync(`${recordPath}.tmp`, recordPath);
  // The engine that started it went away before connecting.
  setTimeout(() => {
    if (!engine && !holdTimer) quit();
  }, 30_000).unref();
});
