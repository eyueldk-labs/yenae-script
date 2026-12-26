import type { Subprocess } from "bun";
import type { RunEvent, RunSource, RunSummary, Store } from "./db";
import { codeOf, type ScriptInfo, type Project } from "./scan";
import type { RunMessage, ToRunner } from "./protocol";
import { Hosts } from "./hosts";
import type { AskRequest } from "@yenae/script";
import { newRunId } from "./ids";
import { ensureInstalled } from "./install";
import { flushText, userMessage, type Agent, type ParseState } from "./agents";
import type { Ui, UiNotes } from "./ui";

/** A window of a running script; `hidden` when it was closed but keeps running in the background. */
export interface RunWindow {
  label: string;
  title: string;
  hidden?: boolean;
  /** Opened from another device: not on this computer's screen yet. */
  away?: boolean;
  /** It shows this web address. */
  url?: string;
}

export interface LiveRun extends RunSummary {
  events: RunEvent[];
  /** The script's open windows (the app lists them, so each can be brought forward). */
  windows?: RunWindow[];
  /** The script's own code changed since it started: a restart picks that up. */
  outdated?: boolean;
  /** Open question from the script, if it is waiting. */
  pendingAsk: { id: number; request: unknown } | null;
}

export type RunListener = (
  msg:
    | { type: "run"; run: RunSummary & { pendingAsk: LiveRun["pendingAsk"] } }
    | { type: "event"; runId: string; event: RunEvent },
) => void;

const MAX_EVENTS = 5000;
const MAX_TEXT = 2_000_000;
/** How long an agent's last output may take to arrive once it has ended. */
const DRAIN = 2000;

/** What a secret value is kept as in run history. */
export const SECRET = "••••••";

/** Builds the command that continues an agent's session (if any) with what the person said. */
export type AgentNext = (session: string | undefined, messages: string[]) => { argv: string[]; stdin: string | undefined };

/** What a script's windows and tray icons need to know of it, even if its files change while it runs. */
export interface RunScript {
  pkgDir: string;
  name: string;
  icon?: string;
  /** Started on another device: its windows show there, not on this computer's screen. */
  away?: boolean;
  /** What it was started with, secrets included, to start it again the same way. */
  params?: Record<string, unknown>;
  /** Its file, and its code when it started (see codeOf). */
  file?: string;
  code?: string;
}

type Run = LiveRun & {
  textSize: number;
  stopping?: boolean;
  /** A coding agent's process, and how to tell it something. */
  proc?: Subprocess;
  say?: (text: string) => void;
  /** Ends an agent's run that is still waiting for its turn. */
  leave?: () => void;
  /** Set once the script's process was asked for. */
  about?: RunScript;
};

/** What the next engine needs to carry on with runs: the engine's notes (see host.ts). */
interface Notes {
  runs: { run: LiveRun; about: RunScript; stopping?: boolean }[];
  ui: UiNotes;
}

export class Runs {
  live = new Map<string, Run>();
  private listeners = new Set<RunListener>();
  private finished = new Map<string, (r: RunSummary) => void>();

  /** Windows, tray icons and hotkeys of running scripts (set by the engine). */
  ui?: Ui;

  private hosts: Hosts;

  constructor(
    private store: Store,
    dataDir: string,
  ) {
    this.hosts = new Hosts(dataDir, { adopt: (notes) => this.adoptRuns(notes as Notes), message: (msg) => this.fromScript(msg) });
  }

  /** Sends a message to a running script's process. */
  toScript(runId: string, msg: ToRunner) {
    this.hosts.send(runId, msg);
  }

  /** Takes over the scripts that kept running through an update. */
  async adopt() {
    await this.hosts.adopt();
  }

  private adoptRuns(notes: Notes) {
    for (const { run, about, stopping } of notes.runs) {
      const textSize = run.events.reduce((n, e) => n + (e.t === "out" || e.t === "err" ? e.text.length : 0), 0);
      this.live.set(run.id, { ...run, about, stopping, textSize });
      this.store.resumeRun(run);
    }
    this.ui?.adopt(notes.ui);
    return notes.runs.map((r) => r.run.id);
  }

  /** Why the runs can't be left to the next engine right now. */
  get stuckHere(): string | null {
    for (const r of this.live.values()) {
      // An agent talks to this engine, so a restart would cut it off halfway through a change.
      if (r.source === "agent") return "a script is being written";
      if (!r.about) return "a script is starting";
    }
    return null;
  }

  /** Leaves the running scripts for the next engine to adopt. Throws, changing nothing, if that fails. */
  async handOver() {
    try {
      await this.hosts.pause();
      await this.ui?.idle();
      await this.hosts.hold((ids): Notes => ({
        runs: [...this.live.values()].flatMap((r) => (r.about && ids.has(r.id) ? [{ run: { ...this.summary(r), events: r.events }, about: r.about, stopping: r.stopping }] : [])),
        ui: this.ui?.notes(ids) ?? { items: [], unanswered: [] },
      }));
    } catch (e) {
      this.hosts.resume();
      throw e;
    }
  }

  /** Ends the scripts and the processes that hold them. */
  quit() {
    this.stopAll();
    this.hosts.quit();
  }

  on(fn: RunListener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(msg: Parameters<RunListener>[0]) {
    for (const l of this.listeners) l(msg);
  }

  private summary(r: LiveRun) {
    const { events: _, ...rest } = r as any;
    delete rest.proc;
    delete rest.textSize;
    delete rest.stopping;
    delete rest.say;
    delete rest.leave;
    delete rest.about;
    return rest as RunSummary & { pendingAsk: LiveRun["pendingAsk"] };
  }

  /** A script run is going (an agent working on the script doesn't count). */
  isRunning(script: string) {
    for (const r of this.live.values()) if (r.script === script && r.source !== "agent") return true;
    return false;
  }

  /** The agent writing or changing a script right now, if any. */
  agentOn(script: string) {
    for (const r of this.live.values()) if (r.script === script && r.source === "agent" && !r.stopping) return r;
  }

  /**
   * A coding agent writing or changing a script, shown like a run of it: its steps and
   * messages stream as the run's output, Stop ends it, and it lands in the script's history.
   * `next` builds the command that continues its session with what the person said while it
   * worked (see say()); without it, they can't add anything.
   */
  startAgent(
    scriptId: string,
    agent: Agent,
    argv: string[],
    cwd: string,
    stdin: string | undefined,
    task: string,
    id: string = newRunId(),
    extra: Record<string, unknown> = {},
    next?: AgentNext,
  ): LiveRun {
    const run: Run = {
      id,
      script: scriptId,
      params: { task, agent: agent.short, ...extra },
      source: "agent",
      status: "running",
      exitCode: null,
      error: null,
      startedAt: Date.now(),
      endedAt: null,
      events: [],
      pendingAsk: null,
      textSize: 0,
    };
    this.live.set(id, run);
    this.store.insertRun(run);
    this.emit({ type: "run", run: this.summary(run) });
    this.push(run, { t: "sys", text: `${agent.short} is working on it…`, at: Date.now() });

    // What the person said while it worked, for the next start (it couldn't take it live).
    const inbox: string[] = [];
    let session: string | undefined;
    let st: ParseState = {};
    let input: { write(s: string): unknown; flush?(): unknown; end(): unknown } | null = null;
    let interrupted = false;
    if (next)
      run.say = (text) => {
        if (input) {
          // Claude Code reads it once its current step is done, and answers it in the same reply.
          input.write(userMessage(text));
          input.flush?.();
          return;
        }
        inbox.push(text);
        // Others are stopped now and continued with the message, if their session can be. Once
        // it has said it's done (or before it has a session, or while it waits on an answer from
        // the person), the message waits for it to end.
        if (!st.result && !run.pendingAsk && session && agent.resumes && run.proc && !interrupted) {
          interrupted = true;
          this.push(run, { t: "sys", text: `Stopping ${agent.short} to pass on your message…`, at: Date.now() });
          killTree(run.proc);
        }
      };

    // One stopped just now can take a moment to end; until then it may still be writing files.
    const ending = [...this.live.values()].filter((r) => r !== run && r.script === scriptId && r.source === "agent" && r.stopping);

    (async () => {
      if (ending.length) await Promise.race([Promise.all(ending.map((r) => this.whenDone(r.id))), new Promise<void>((resolve) => (run.leave = resolve))]);
      if (run.stopping) return this.finish(run, null, null);
      let cmd = { argv, stdin };
      for (;;) {
        st = {};
        interrupted = false;
        let errTail = "";
        const live = !!agent.live;
        const proc = Bun.spawn(cmd.argv, {
          cwd,
          stdin: live ? "pipe" : cmd.stdin === undefined ? "ignore" : new Blob([cmd.stdin]),
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
          env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", PWD: cwd },
          // Its own process group, so Stop reaches what it started too (see killTree).
          detached: process.platform !== "win32",
        } as any);
        run.proc = proc;
        if (live) {
          input = proc.stdin as any;
          input!.write(userMessage(cmd.stdin ?? task));
          input!.flush?.();
        }
        // Its reply is done: no more input, so it ends (a message already sent still gets answered).
        const close = () => {
          if (!input) return;
          const i = input;
          input = null;
          try {
            i.end();
          } catch {}
        };
        // A program it started can outlive it and hold its output open, so that is read for just a moment more.
        let drain: Timer | undefined;
        const drained = proc.exited.then(() => new Promise<void>((resolve) => (drain = setTimeout(resolve, DRAIN))));
        const lines = async (stream: ReadableStream<Uint8Array>, each: (l: string) => void) => {
          const dec = new TextDecoder();
          let buf = "";
          const reader = stream.getReader();
          drained.then(() => reader.cancel()).catch(() => {});
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n")) >= 0) {
              each(buf.slice(0, i));
              buf = buf.slice(i + 1);
            }
          }
          if (buf) each(buf);
        };
        await Promise.all([
          lines(proc.stdout as any, (l) => {
            for (const e of agent.parse(l, st)) this.push(run, e);
            if (st.session) session = st.session;
            if (st.result) close();
          }),
          lines(proc.stderr as any, (l) => (errTail = (errTail + l + "\n").slice(-2000))),
        ]);
        const code = await proc.exited;
        clearTimeout(drain);
        close();
        for (const e of flushText(st)) this.push(run, e);
        if (st.session) session = st.session;
        // The agent's own session, so a chat can continue it next time.
        if (session) run.params = { ...run.params, session };
        const ok = code === 0 && (st.result?.ok ?? true);
        const why = ok || interrupted || run.stopping ? null : (st.result && !st.result.ok && st.result.text) || errTail.trim().split("\n").slice(-3).join("\n") || `${agent.short} stopped with an error.`;
        if (why) this.push(run, { t: "err", text: why + "\n", at: Date.now() });
        // Messages still waiting get their turn, even if what came before them failed.
        if (!run.stopping && next && inbox.length) {
          cmd = next(agent.resumes ? session : undefined, inbox.splice(0));
          continue;
        }
        if (why) run.error = why;
        this.finish(run, ok ? 0 : code || 1, null);
        return;
      }
    })().catch((e) => this.finish(run, null, e?.message ?? String(e)));
    return run;
  }

  /**
   * Something the person tells an agent while it works: it shows in the conversation and goes
   * to the agent. If the agent is waiting on a question, it's the answer.
   */
  say(runId: string, text: string) {
    const run = this.live.get(runId);
    if (text.trim() && run?.pendingAsk && this.agentAnswers.has(runId)) return this.answer(runId, run.pendingAsk.id, text.trim());
    this.tell(runId, text);
  }

  /** Like say(), but never taken as the answer to a question the agent is waiting on. */
  tell(runId: string, text: string) {
    const msg = text.trim();
    if (!msg) throw new Error("Say what you'd like it to know.");
    const run = this.live.get(runId);
    if (!run || run.source !== "agent") throw new Error("It has already finished. Send it as a new message.");
    if (!run.say) throw new Error("This one can't take messages while it works.");
    this.push(run, { t: "you", text: msg, at: Date.now() });
    run.say(msg);
  }

  get(id: string) {
    const live = this.live.get(id);
    if (live) return { ...this.summary(live), events: live.events };
    const done = this.store.getRun(id);
    return done ? { ...done, pendingAsk: null } : null;
  }

  /** Resolves when the run ends. */
  whenDone(id: string): Promise<RunSummary> {
    const live = this.live.get(id);
    if (!live) return Promise.resolve(this.store.getRun(id)!);
    return new Promise((resolve) => {
      const prev = this.finished.get(id);
      this.finished.set(id, (r) => {
        prev?.(r);
        resolve(r);
      });
    });
  }

  start(script: ScriptInfo, project: Project, params: Record<string, unknown>, source: RunSource, away = false): LiveRun {
    const id = newRunId();
    // Secret values (passwords, keys) go to the script but are never kept in its history.
    const kept = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, (script.params as any)?.[k]?.secret && v !== "" && v != null ? SECRET : v]));
    const run: Run = {
      id,
      script: script.id,
      params: kept,
      source,
      status: "running",
      exitCode: null,
      error: null,
      startedAt: Date.now(),
      endedAt: null,
      events: [],
      pendingAsk: null,
      textSize: 0,
    };
    this.live.set(id, run);
    this.store.insertRun(run);
    this.emit({ type: "run", run: this.summary(run) });
    this.launch(run, script, project, params, away).catch((e) => this.finish(run, null, e.message ?? String(e)));
    return run;
  }

  /** A run's windows changed: the app's list of them follows. */
  setWindows(runId: string, windows: RunWindow[]) {
    const run = this.live.get(runId);
    if (!run) return;
    run.windows = windows;
    this.emit({ type: "run", run: this.summary(run) as any });
  }

  /** Files changed: notes which running scripts started with older code. */
  checkCode() {
    for (const run of this.live.values()) {
      if (!run.about?.file) continue;
      const outdated = codeOf(run.about.file) !== run.about.code;
      if (!!run.outdated === outdated) continue;
      run.outdated = outdated;
      this.emit({ type: "run", run: this.summary(run) });
    }
  }

  /** A line from the app in a live run's output (what it opened, closed…). */
  note(runId: string, text: string) {
    const run = this.live.get(runId);
    if (run) this.push(run, { t: "sys", text, at: Date.now() });
  }

  private push(run: Run, event: RunEvent) {
    if ((event.t === "out" || event.t === "err") && event.text) {
      if (run.textSize > MAX_TEXT) return;
      run.textSize += event.text.length;
      if (run.textSize > MAX_TEXT) event = { t: "sys", text: "Output limit reached; the rest is not shown.", at: event.at };
      const last = run.events[run.events.length - 1];
      // Merge consecutive chunks from the same stream to keep history small.
      if (last && last.t === event.t && "text" in last && event.at - last.at < 1000 && last.text.length < 8000) {
        last.text += (event as any).text;
        this.emit({ type: "event", runId: run.id, event: { ...event } });
        return;
      }
    }
    if (run.events.length >= MAX_EVENTS) return;
    run.events.push(event);
    this.emit({ type: "event", runId: run.id, event });
  }

  private async launch(run: Run, script: ScriptInfo, project: Project, params: Record<string, unknown>, away: boolean) {
    await ensureInstalled(project.dir, (text) => this.push(run, { t: "sys", text, at: Date.now() }));
    if (run.stopping) return this.finish(run, null, null);
    const code = codeOf(script.file);
    await this.hosts.spawn(run.id, script.path, project.dir, {
      YENAE_PARAMS: JSON.stringify(params),
      YENAE_EXPORT: script.export,
      YENAE_RUN_ID: run.id,
      FORCE_COLOR: "0",
      NO_COLOR: "1",
    });
    run.about = { pkgDir: project.dir, name: script.name, icon: script.icon, away, params, file: script.file, code };
    if (run.stopping) this.hosts.kill(run.id);
  }

  /** What a script's process printed, asked for or did. */
  private fromScript(m: RunMessage) {
    const run = this.live.get(m.run);
    if (!run) return;
    const at = Date.now();
    if (m.t === "out") return this.push(run, { t: m.stream, text: m.text, at });
    if (m.t === "exit") return this.finish(run, m.code, null);
    const msg = m.msg;
    switch (msg.t) {
      case "show":
        this.push(run, { t: "show", item: msg.item, at });
        break;
      case "ask":
        run.pendingAsk = { id: msg.id, request: msg.request };
        run.status = "waiting";
        this.push(run, { t: "ask", id: msg.id, request: msg.request, at });
        this.emit({ type: "run", run: this.summary(run) });
        break;
      case "error":
        run.error = msg.message;
        break;
      case "ui":
        this.ui?.fromScript(run.id, msg.id, msg.cmd);
        break;
    }
  }

  private finish(run: Run, code: number | null, error: string | null) {
    if (!this.live.has(run.id)) return;
    this.ui?.cleanup(run.id);
    run.exitCode = code;
    if (error) run.error = error;
    run.status = run.stopping ? "stopped" : code === 0 && !run.error ? "ok" : "failed";
    run.endedAt = Date.now();
    run.pendingAsk = null;
    // An agent still waiting on a question gets an empty answer and goes on to end.
    this.agentAnswers.get(run.id)?.(null);
    this.agentAnswers.delete(run.id);
    const ms = run.endedAt - run.startedAt;
    const label = run.status === "ok" ? "Done" : run.status === "stopped" ? "Stopped" : "Failed";
    // A stopped run's exit code is just the kill signal, so only failures show it.
    const exit = run.status === "failed" && code !== null && code !== 0 ? ` (exit ${code})` : "";
    this.push(run, { t: "sys", text: `${label} in ${fmtMs(ms)}${exit}`, at: run.endedAt });
    this.store.finishRun(run, run.events);
    this.store.pruneRuns(run.script);
    this.live.delete(run.id);
    this.emit({ type: "run", run: this.summary(run) });
    this.finished.get(run.id)?.(this.summary(run));
    this.finished.delete(run.id);
  }

  /** Agents waiting on the person's answer to a question: run id -> resolve. */
  private agentAnswers = new Map<string, (v: unknown) => void>();

  /**
   * An agent asking the person something (it's told not to, but just in case): shown like a
   * script's question, and the answer goes back to the agent.
   */
  askFromAgent(runId: string, request: AskRequest): Promise<unknown> {
    const run = this.live.get(runId);
    if (!run || run.source !== "agent") throw new Error("No agent run with that id is working right now.");
    if (run.pendingAsk) throw new Error("A question is already waiting for an answer.");
    const id = (run.events.filter((e) => e.t === "ask").length || 0) + 1;
    run.pendingAsk = { id, request };
    run.status = "waiting";
    this.push(run, { t: "ask", id, request, at: Date.now() });
    this.emit({ type: "run", run: this.summary(run) });
    return new Promise((resolve) => this.agentAnswers.set(runId, resolve));
  }

  answer(runId: string, askId: number, value: unknown) {
    const run = this.live.get(runId);
    if (!run || run.pendingAsk?.id !== askId) throw new Error("That question is no longer open.");
    const toAgent = this.agentAnswers.get(runId);
    if (toAgent) {
      this.agentAnswers.delete(runId);
      toAgent(value);
    } else this.hosts.send(runId, { t: "answer", id: askId, value });
    run.pendingAsk = null;
    run.status = "running";
    this.push(run, { t: "answer", id: askId, value, at: Date.now() });
    this.emit({ type: "run", run: this.summary(run) });
  }

  stop(runId: string) {
    const run = this.live.get(runId);
    if (!run) return;
    run.stopping = true;
    run.leave?.();
    if (run.proc) killTree(run.proc);
    else this.hosts.kill(runId);
  }

  stopAll() {
    for (const id of this.live.keys()) this.stop(id);
  }
}

/** Stops an agent and anything it started. */
function killTree(proc: Subprocess) {
  if (process.platform === "win32") {
    // Kills child processes too; proc.kill() alone would leave them running.
    Bun.spawn(["taskkill", "/pid", String(proc.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore", windowsHide: true } as any);
  } else {
    // The agent leads its own process group: a minus sign signals all of it. False once all of it has ended.
    const signal = (name: NodeJS.Signals | 0) => {
      try {
        return process.kill(-proc.pid, name);
      } catch {
        return false;
      }
    };
    signal("SIGTERM");
    const force = setTimeout(() => signal("SIGKILL"), 3000);
    // With nothing left of it, its number could go to another program: leave that alone.
    proc.exited.then(() => signal(0) || clearTimeout(force));
  }
}

function fmtMs(ms: number) {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}
