/**
 * The engine's side of the processes that hold running scripts (host.ts). New scripts start
 * in this engine's own host. After an update there are older ones too: their scripts carry on
 * there, and each host goes once its last script ends.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { BUN, BUNDLED, HOST, RUNNER } from "./paths";
import { onLines } from "./lines";
import type { FromHost, HostRecord, RunMessage, ToHost, ToRunner } from "./protocol";

/** Generous: the first start of a freshly copied Bun can wait for a virus scan. */
const START_TIMEOUT = 45_000;
const ANSWER_TIMEOUT = 10_000;
/** After this long, an engine that took over an update's scripts is known to work. */
const SETTLE_MS = 2 * 60_000;

export interface HostEvents {
  /** The notes the last engine left with a host. Returns the runs taken over. */
  adopt(notes: unknown): string[];
  message(msg: RunMessage): void;
}

interface Host {
  socket: Socket;
  runs: Set<string>;
  /** Started by an engine before this one. */
  old: boolean;
  answered: Partial<Record<"paused" | "held", () => void>>;
}

const send = (host: Host, msg: ToHost) => host.socket.write(JSON.stringify(msg) + "\n");

/** Sends a request and waits for its answer. */
function ask(host: Host, msg: ToHost, answer: "paused" | "held") {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The running scripts didn't answer.")), ANSWER_TIMEOUT);
    host.answered[answer] = () => {
      clearTimeout(timer);
      resolve();
    };
    send(host, msg);
  });
}

export class Hosts {
  private hosts = new Set<Host>();
  private byRun = new Map<string, Host>();
  /** Where this engine starts scripts. */
  private own: Promise<Host> | null = null;
  private dir: string;

  constructor(
    private dataDir: string,
    private events: HostEvents,
  ) {
    this.dir = join(dataDir, "hosts");
  }

  /** Takes over the scripts an update left running. */
  async adopt() {
    const records = existsSync(this.dir) ? readdirSync(this.dir).filter((f) => f.endsWith(".json")) : [];
    await Promise.all(
      records.map(async (f) => {
        const path = join(this.dir, f);
        try {
          const host = await this.connect(path, true);
          if (!host.runs.size) return send(host, { t: "quit" });
          setTimeout(() => this.hosts.has(host) && send(host, { t: "settled" }), SETTLE_MS).unref();
        } catch {
          // Left by a host that ended without cleaning up (the computer was turned off).
          rmSync(path, { force: true });
        }
      }),
    );
  }

  async spawn(run: string, script: string, cwd: string, env: Record<string, string>) {
    const [bun, host] = await Promise.all([ownBun(this.dataDir), (this.own ??= this.start())]);
    host.runs.add(run);
    this.byRun.set(run, host);
    send(host, { t: "spawn", run, cmd: [bun, RUNNER, "run", script], cwd, env });
  }

  send(run: string, msg: ToRunner) {
    const host = this.byRun.get(run);
    if (host) send(host, { t: "send", run, msg });
  }

  kill(run: string) {
    const host = this.byRun.get(run);
    if (host) send(host, { t: "kill", run });
  }

  /** From here on the hosts keep what scripts say, instead of passing it on. */
  async pause() {
    await Promise.all([...this.hosts].map((h) => ask(h, { t: "pause" }, "paused")));
  }

  /** Leaves the scripts to the next engine, with this one's notes on them. */
  async hold(notes: (runs: ReadonlySet<string>) => unknown) {
    await Promise.all([...this.hosts].map((h) => (h.runs.size ? ask(h, { t: "hold", saved: notes(h.runs) }, "held") : send(h, { t: "quit" }))));
  }

  /** After pause (and hold): the engine stays after all. */
  resume() {
    for (const h of this.hosts) send(h, { t: "resume" });
  }

  /** Ends every script. */
  quit() {
    for (const h of this.hosts) send(h, { t: "quit" });
  }

  private async start(): Promise<Host> {
    try {
      const bun = await ownBun(this.dataDir);
      const id = crypto.randomUUID();
      Bun.spawn([bun, HOST, this.dataDir, id], {
        // Not the app's folder: Windows would keep that from being replaced.
        cwd: this.dataDir,
        env: process.env,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
        // On its own, so it outlives this engine.
        detached: true,
      }).unref();
      const record = join(this.dir, `${id}.json`);
      for (const end = Date.now() + START_TIMEOUT; !existsSync(record); await Bun.sleep(10))
        if (Date.now() > end) throw new Error("The part of Yenae Script that runs scripts didn't start.");
      return await this.connect(record, false);
    } catch (e) {
      this.own = null;
      throw e;
    }
  }

  private connect(recordPath: string, old: boolean): Promise<Host> {
    return new Promise((resolve, reject) => {
      const record: HostRecord = JSON.parse(readFileSync(recordPath, "utf8"));
      const socket = connect(record.port, "127.0.0.1");
      const host: Host = { socket, runs: new Set(), old, answered: {} };
      const timer = setTimeout(() => socket.destroy(), ANSWER_TIMEOUT);
      socket.setNoDelay(true);
      socket.on("connect", () => send(host, { t: "hello", token: record.token }));
      socket.on("error", () => {}); // "close" follows
      socket.on("close", () => {
        clearTimeout(timer);
        reject(new Error("The scripts' host closed."));
        this.gone(host);
      });
      onLines(socket, (line) => {
        const msg: FromHost = JSON.parse(line);
        switch (msg.t) {
          case "welcome":
            clearTimeout(timer);
            this.hosts.add(host);
            for (const run of msg.saved ? this.events.adopt(msg.saved) : []) {
              host.runs.add(run);
              this.byRun.set(run, host);
            }
            resolve(host);
            break;
          case "paused":
          case "held":
            host.answered[msg.t]?.();
            break;
          default:
            this.message(host, msg);
        }
      });
    });
  }

  private message(host: Host, msg: RunMessage) {
    if (msg.t === "exit") {
      this.byRun.delete(msg.run);
      host.runs.delete(msg.run);
    }
    this.events.message(msg);
    if (msg.t === "exit" && host.old && !host.runs.size) send(host, { t: "quit" });
  }

  /** A host ended. Its scripts ended with it, if it still had any. */
  private gone(host: Host) {
    if (!this.hosts.delete(host)) return;
    if (!host.old) this.own = null;
    for (const run of host.runs) {
      this.byRun.delete(run);
      this.events.message({ t: "ipc", run, msg: { t: "error", message: "The script ended unexpectedly." } });
      this.events.message({ t: "exit", run, code: null });
    }
  }
}

let copying: Promise<string> | undefined;

/**
 * The Bun that scripts run on: a copy in the data folder. An update replaces the app's own,
 * which can't be done on Windows while a script is running on it.
 */
export function ownBun(dataDir: string): Promise<string> {
  if (!BUNDLED) return Promise.resolve(BUN);
  return (copying ??= (async () => {
    const root = join(dataDir, "runtime");
    const dir = join(root, `bun-${Bun.version}`);
    const exe = join(dir, process.platform === "win32" ? "bun.exe" : "bun");
    if (!existsSync(exe)) {
      mkdirSync(dir, { recursive: true });
      const part = `${exe}.${process.pid}.part`;
      await copyFile(BUN, part);
      renameSync(part, exe);
    }
    return exe;
  })().catch((e) => {
    copying = undefined;
    throw e;
  }));
}

/** Removes the copies of Bun that earlier versions left. */
export function removeOldBuns(dataDir: string) {
  const root = join(dataDir, "runtime");
  if (!BUNDLED || !existsSync(root)) return;
  for (const f of readdirSync(root)) {
    if (f === `bun-${Bun.version}`) continue;
    try {
      rmSync(join(root, f), { recursive: true, force: true });
    } catch {} // Windows, with a script still running on it: next time.
  }
}
