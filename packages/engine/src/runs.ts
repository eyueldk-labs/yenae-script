import type { Subprocess } from "bun";
import { RUN_SCRIPT } from "./paths";
import type { RunEvent, RunSource, RunSummary, Store } from "./db";
import type { ScriptInfo, Project } from "./scan";
import type { ToEngine } from "./protocol";
import type { AskRequest } from "@yenae/script";
import { ensureInstalled } from "./install";
import { flushText, type Agent, type ParseState } from "./agents";

export interface LiveRun extends RunSummary {
  events: RunEvent[];
  /** Open question from the script, if it is waiting. */
  pendingAsk: { id: number; request: unknown } | null;
}

export type RunListener = (
  msg:
    | { type: "run"; run: RunSummary & { pendingAsk: LiveRun["pendingAsk"] } }
    | { type: "event"; runId: string; event: RunEvent }
    /** A script sent its page new state. */
    | { type: "page"; script: string; state: unknown },
) => void;

const MAX_EVENTS = 5000;
const MAX_TEXT = 2_000_000;

/** What a secret value is kept as in run history. */
export const SECRET = "••••••";

export class Runs {
  live = new Map<string, LiveRun & { proc?: Subprocess; textSize: number; stopping?: boolean }>();
  private listeners = new Set<RunListener>();
  private finished = new Map<string, (r: RunSummary) => void>();

  constructor(private store: Store) {}

  on(fn: RunListener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(msg: Parameters<RunListener>[0]) {
    for (const l of this.listeners) l(msg);
  }

  private summary(r: LiveRun) {
    const { events, ...rest } = r as any;
    delete rest.proc;
    delete rest.textSize;
    delete rest.stopping;
    return rest as RunSummary & { pendingAsk: LiveRun["pendingAsk"] };
  }

  /** A script run is going (an agent working on the script doesn't count). */
  isRunning(script: string) {
    for (const r of this.live.values()) if (r.script === script && r.source !== "agent") return true;
    return false;
  }

  /**
   * A coding agent writing or changing a script, shown like a run of it: its steps and
   * messages stream as the run's output, Stop ends it, and it lands in the script's history.
   */
  startAgent(
    scriptId: string,
    agent: Agent,
    argv: string[],
    cwd: string,
    stdin: string | undefined,
    task: string,
    id: string = crypto.randomUUID(),
    extra: Record<string, unknown> = {},
  ): LiveRun {
    const run: LiveRun & { textSize: number; proc?: Subprocess; stopping?: boolean } = {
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

    const st: ParseState = {};
    let errTail = "";
    (async () => {
      const proc = Bun.spawn(argv, {
        cwd,
        stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
        env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", PWD: cwd },
      } as any);
      run.proc = proc;
      const lines = async (stream: ReadableStream<Uint8Array>, each: (l: string) => void) => {
        const dec = new TextDecoder();
        let buf = "";
        for await (const chunk of stream as any) {
          buf += dec.decode(chunk, { stream: true });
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
        }),
        lines(proc.stderr as any, (l) => (errTail = (errTail + l + "\n").slice(-2000))),
      ]);
      const code = await proc.exited;
      for (const e of flushText(st)) this.push(run, e);
      // The agent's own session, so a chat can continue it next time.
      if (st.session) run.params = { ...run.params, session: st.session };
      const ok = code === 0 && (st.result?.ok ?? true);
      if (!ok && !run.stopping) {
        const why = (st.result && !st.result.ok && st.result.text) || errTail.trim().split("\n").slice(-3).join("\n") || `${agent.short} stopped with an error.`;
        run.error = why;
        this.push(run, { t: "err", text: why + "\n", at: Date.now() });
      }
      this.finish(run, ok ? 0 : code || 1, null);
    })().catch((e) => this.finish(run, null, e?.message ?? String(e)));
    return run;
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

  start(script: ScriptInfo, project: Project, params: Record<string, unknown>, source: RunSource): LiveRun {
    const id = crypto.randomUUID();
    // Secret values (passwords, keys) go to the script but are never kept in its history.
    const kept = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, (script.params as any)?.[k]?.secret && v !== "" && v != null ? SECRET : v]));
    const run: LiveRun & { textSize: number } = {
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
    this.launch(run, script, project, params).catch((e) => this.finish(run, null, e.message ?? String(e)));
    return run;
  }

  private push(run: LiveRun & { textSize: number }, event: RunEvent) {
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

  private async launch(run: LiveRun & { textSize: number; proc?: Subprocess; stopping?: boolean }, script: ScriptInfo, project: Project, params: Record<string, unknown>) {
    await ensureInstalled(project.dir, (text) => this.push(run, { t: "sys", text, at: Date.now() }));
    if (run.stopping) return this.finish(run, null, null);

    let doneTimer: Timer | undefined;
    const proc = Bun.spawn([...RUN_SCRIPT, "run", script.path], {
      cwd: project.dir,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      serialization: "json",
      windowsHide: true,
      env: {
        ...process.env,
        YENAE_PARAMS: JSON.stringify(params),
        YENAE_EXPORT: script.export,
        YENAE_RUN_ID: run.id,
        FORCE_COLOR: "0",
        NO_COLOR: "1",
      },
      ipc: (msg: ToEngine) => {
        const at = Date.now();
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
          case "page":
            this.pageState.set(run.script, msg.state);
            this.emit({ type: "page", script: run.script, state: msg.state });
            break;
          case "actionDone": {
            const w = this.actionWaiters.get(`${run.id}:${msg.id}`);
            this.actionWaiters.delete(`${run.id}:${msg.id}`);
            w?.(msg);
            break;
          }
          case "done":
            // run() finished. Give stray timers a moment, then end the process.
            doneTimer = setTimeout(() => proc.kill(), 3000);
            break;
        }
      },
    } as any);
    run.proc = proc;

    const pump = async (stream: ReadableStream<Uint8Array>, t: "out" | "err") => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) this.push(run, { t, text: decoder.decode(chunk, { stream: true }), at: Date.now() });
    };
    await Promise.all([pump(proc.stdout as unknown as ReadableStream, "out"), pump(proc.stderr as unknown as ReadableStream, "err")]);
    const code = await proc.exited;
    clearTimeout(doneTimer);
    this.finish(run, doneTimer ? 0 : code, null);
  }

  private finish(run: LiveRun & { stopping?: boolean }, code: number | null, error: string | null) {
    if (!this.live.has(run.id)) return;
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
    this.push(run as any, { t: "sys", text: `${label} in ${fmtMs(ms)}${exit}`, at: run.endedAt });
    this.store.finishRun(run, run.events);
    this.store.pruneRuns(run.script);
    this.live.delete(run.id);
    this.emit({ type: "run", run: this.summary(run) });
    this.finished.get(run.id)?.(this.summary(run));
    this.finished.delete(run.id);
  }

  /** The latest state each script sent its page. */
  pageState = new Map<string, unknown>();
  private actionWaiters = new Map<string, (m: { value?: unknown; error?: string }) => void>();
  private nextAction = 1;

  /**
   * A page called one of its script's actions. A running script handles it itself (so it
   * shares the run's state); otherwise the action runs on its own, in a short process.
   */
  async action(script: ScriptInfo, project: Project, name: string, data: unknown): Promise<unknown> {
    const live = [...this.live.values()].find((r) => r.script === script.id && r.source !== "agent" && (r as any).proc);
    const done = (m: { value?: unknown; error?: string }) => {
      if (m.error) throw new Error(m.error);
      return m.value;
    };
    if (live) {
      const id = this.nextAction++;
      const reply = new Promise<{ value?: unknown; error?: string }>((resolve) => this.actionWaiters.set(`${live.id}:${id}`, resolve));
      (live as any).proc.send({ t: "action", id, name, data });
      return done(await Promise.race([reply, Bun.sleep(60_000).then(() => ({ error: "The script didn't answer." }))]));
    }
    let result: { value?: unknown; error?: string } = { error: "The action didn't finish." };
    const proc = Bun.spawn([...RUN_SCRIPT, "action", script.path], {
      cwd: project.dir,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      serialization: "json",
      windowsHide: true,
      env: { ...process.env, YENAE_EXPORT: script.export, YENAE_ACTION: name, YENAE_ACTION_DATA: JSON.stringify(data ?? null) },
      ipc: (msg: ToEngine) => {
        if (msg.t === "actionDone") result = msg;
        else if (msg.t === "page") {
          this.pageState.set(script.id, msg.state);
          this.emit({ type: "page", script: script.id, state: msg.state });
        } else if (msg.t === "done") setTimeout(() => proc.kill(), 1000);
      },
    } as any);
    const t = setTimeout(() => proc.kill(), 60_000);
    const err = await new Response(proc.stderr as any).text();
    await proc.exited;
    clearTimeout(t);
    if (result.error === "The action didn't finish." && err.trim()) result = { error: err.trim().split("\n").find((l) => l.trim() && !/^\s+at\s/.test(l)) ?? err.trim() };
    return done(result);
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
    } else if (run.proc) run.proc.send({ t: "answer", id: askId, value });
    else throw new Error("That question is no longer open.");
    run.pendingAsk = null;
    run.status = "running";
    this.push(run, { t: "answer", id: askId, value, at: Date.now() });
    this.emit({ type: "run", run: this.summary(run) });
  }

  stop(runId: string) {
    const run = this.live.get(runId);
    if (!run) return;
    run.stopping = true;
    if (run.proc) killTree(run.proc);
  }

  stopAll() {
    for (const id of this.live.keys()) this.stop(id);
  }
}

/** Stop a script and anything it started. */
function killTree(proc: Subprocess) {
  if (process.platform === "win32") {
    // Kills child processes too; proc.kill() alone would leave them running.
    Bun.spawn(["taskkill", "/pid", String(proc.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore", windowsHide: true } as any);
  } else {
    proc.kill("SIGTERM");
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }, 3000);
  }
}

function fmtMs(ms: number) {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}
