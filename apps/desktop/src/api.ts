/** Client for the engine's local API. */

/**
 * A coding agent installed on this computer ("Claude Code", short "Claude"), the effort levels
 * it takes when its model isn't picked, and whether a model must be picked.
 */
export type Harness = { id: string; name: string; short: string; efforts: string[]; needsModel?: boolean };
/** Who does the work: an agent, and its model and effort (unset: its own defaults). */
export type AgentPick = { harness: string; model?: string; effort?: string };
export type AgentModel = { id: string; name: string; efforts: string[] };

export interface ParamSpec {
  kind: "text" | "number" | "boolean" | "select" | "file" | "folder";
  label?: string;
  description?: string;
  default?: unknown;
  optional?: boolean;
  placeholder?: string;
  multiline?: boolean;
  secret?: boolean;
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
}

export interface Script {
  /** "photo-tools", or "photo-tools#rename" for a package's named export. */
  id: string;
  /** Its package. */
  project: string;
  /** Which export it is ("default" or a name). */
  export: string;
  /** It uses the SDK's old API: the AI can update it. */
  oldApi?: boolean;
  name: string;
  description?: string;
  /** Icon name from defineScript (see the SDK's ICONS). */
  icon?: string;
  params: Record<string, ParamSpec>;
  /** What the script suggests: an interval or a cron. */
  schedule?: { every?: string; cron?: string };
  plain: boolean;
  /** The script calls ask.* itself, so a run may stop and wait for an answer. */
  asks: boolean;
  error?: string;
}

export interface Schedule {
  script: string;
  /** An interval ("10m") or a cron ("0 9 * * 1-5"). */
  every: string;
  params: Record<string, unknown>;
  enabled: boolean;
  nextRun: number | null;
  lastRunId: string | null;
  last: RunSummary | null;
}

export type RunStatus = "running" | "waiting" | "ok" | "failed" | "stopped";

export interface RunSummary {
  id: string;
  script: string;
  params: Record<string, unknown>;
  source: "manual" | "schedule" | "mcp" | "agent" | "startup" | "always";
  status: RunStatus;
  exitCode: number | null;
  error: string | null;
  startedAt: number;
  endedAt: number | null;
  pendingAsk?: { id: number; request: AskRequest } | null;
  /** Stop was pressed and it hasn't ended yet. */
  stopping?: boolean;
  /** A running script's windows (hidden: closed by the person, still there to bring back). */
  windows?: ScriptWindow[];
  /** The script's own code changed since it started: restart() picks that up. */
  outdated?: boolean;
}

/** One of a running script's windows. */
export interface ScriptWindow {
  label: string;
  title: string;
  hidden?: boolean;
  /** Opened from another device: not on the computer's screen yet. */
  away?: boolean;
  /** It shows this web address. */
  url?: string;
}

/** How another device shows a script's window: its page and the ticket its messages carry, or a web address. */
export type WindowPage = { title: string; size?: [number, number] } & ({ src: string; ticket: string } | { url: string });
/** A message to or from a script's window (the engine's ui.ts names them). */
export type WindowMsg = { kind: string; [key: string]: unknown };

export type AskRequest =
  | { kind: "text"; message: string; default?: string; secret?: boolean; multiline?: boolean; placeholder?: string }
  | { kind: "number"; message: string; default?: number; min?: number; max?: number }
  | { kind: "select"; message: string; options: { value: string; label: string }[]; default?: string }
  | { kind: "confirm"; message: string; default?: boolean }
  | { kind: "file" | "folder"; message: string; default?: string };

export type ShowItem =
  | { kind: "text"; text: string }
  | { kind: "markdown"; markdown: string }
  | { kind: "table"; rows: Record<string, unknown>[] };

export type RunEvent =
  | { t: "out" | "err" | "sys" | "you"; text: string; at: number }
  | { t: "show"; item: ShowItem; at: number }
  | { t: "ask"; id: number; request: AskRequest; at: number }
  | { t: "answer"; id: number; value: unknown; at: number };

export interface RunDetail extends RunSummary {
  events: RunEvent[];
}

export interface State {
  workspace: string;
  mcpUrl: string;
  projects: { id: string; name: string }[];
  scripts: Script[];
  schedules: Schedule[];
  live: RunDetail[];
  /** Newest runs of any script. */
  recent: RunSummary[];
  /** The newest run of each script, by script id. */
  lastRuns: Record<string, RunSummary>;
  harnesses: Harness[];
  /** Scripts that run when the computer starts. */
  startup: string[];
  /** Scripts kept running: started with the app and again whenever they stop. */
  alwaysOn: string[];
  /** Named sets of values saved for a script. */
  presets: Record<string, Preset[]>;
  /** Scripts that moved to packages of their own (old id -> new id). */
  moved: Record<string, string>;
  /** Scripts in an older layout the app no longer reads ("Update my scripts" converts them). */
  legacy: string[];
  /** Scripts on the SDK's old API ("Update them" brings them up to date too). */
  oldApi: string[];
  platform: string;
}

export type ServerMsg =
  | { type: "state" }
  | { type: "run"; run: RunSummary }
  | { type: "event"; runId: string; event: RunEvent }
  | { type: "window"; label: string; msg: WindowMsg };

/** Opening the app from the person's other devices (see the engine's remote.ts). */
export interface Remote {
  on: boolean;
  status:
    | { step: "off" | "getting" | "starting" }
    | { step: "signIn" | "approve" | "https"; url: string }
    | { step: "on"; address: string }
    | { step: "error"; message: string };
  devices: { id: string; name: string; addedAt: number; seenAt: number }[];
}

/** This is another device's browser: the engine's gate marks the page it serves. */
export const isRemote = () => !!document.querySelector('meta[name="yenae-remote"]');

/** This device has to be added on the computer first. */
export class NotAdded extends Error {}

export const isTauri = () => "__TAURI_INTERNALS__" in window;

export interface Conn {
  base: string;
  token: string;
}

/** In the app, ask Tauri where the engine is. On another device, it is where the page came from. In a browser (dev), read ?engine=&token=. */
export async function connect(): Promise<Conn> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    // The shell starts (and if needed restarts) the engine; a first start after an install
    // can take a while (a virus scan of the new files). Wait until it's up or says it failed.
    for (;;) {
      const info = await invoke<{ port: number; token: string } | null>("engine_info");
      if (info) return { base: `http://127.0.0.1:${info.port}`, token: info.token };
      const st = await invoke<EngineStatus>("engine_status").catch(() => null);
      if (st?.failed) throw new EngineError(st);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (isRemote()) {
    // Opened with an invite: it is used up here, and the browser keeps this device's key.
    const code = /^#add=(.+)$/.exec(location.hash)?.[1];
    if (code) {
      history.replaceState(null, "", "/");
      const res = await fetch("/remote/add", { method: "POST", body: JSON.stringify({ code }) });
      // Opening a used invite again on a device that was added is fine.
      if (!res.ok && (await fetch("/api/state")).status === 401) throw new NotAdded((await res.json().catch(() => ({}))).error);
    } else if ((await fetch("/api/state")).status === 401) throw new NotAdded();
    return { base: location.origin, token: "" };
  }
  const q = new URLSearchParams(location.search);
  const token = q.get("token") ?? localStorage.getItem("yenae.token") ?? "";
  const base = q.get("engine") ?? localStorage.getItem("yenae.engine") ?? "http://127.0.0.1:47321";
  try {
    localStorage.setItem("yenae.token", token);
    localStorage.setItem("yenae.engine", base);
  } catch {}
  return { base, token };
}

export type Preset = { name: string; values: Record<string, unknown> };

export type EngineStatus = { ready: boolean; failed: string | null; log: string[]; version: string; logFile: string };

/** The engine couldn't be started; carries what it said, for the error screen. */
export class EngineError extends Error {
  constructor(public status: EngineStatus) {
    super(status.failed ?? "The background engine didn't start.");
  }
}

export class Api {
  private socket: WebSocket | null = null;
  private windows = new Map<string, (msg: WindowMsg) => void>();
  /** Runs started from this page. */
  readonly started = new Set<string>();
  private startedListener?: () => void;

  constructor(private conn: Conn) {}

  get token() {
    return this.conn.token;
  }

  private async req<T>(path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.conn.base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...(this.conn.token && { authorization: `Bearer ${this.conn.token}` }), "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      // fetch only says "Failed to fetch"; the cause is almost always the engine being down.
      throw new Error(isRemote() ? "Can't reach your computer. Is it on, and is Tailscale connected on this device?" : "The engine isn't responding.");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data as T;
  }

  state = () => this.req<State>("/api/state");
  rescan = () => this.req<State>("/api/rescan", {});
  run = async (script: string, params: Record<string, unknown>) => {
    const run = await this.req<{ id: string }>("/api/run", { script, params });
    this.started.add(run.id);
    this.startedListener?.();
    return run;
  };
  /** Hears that a run was started from this page. Returns a function that stops it. */
  onStarted(fn: () => void) {
    this.startedListener = fn;
    return () => {
      if (this.startedListener === fn) this.startedListener = undefined;
    };
  }
  runs = (script: string) => this.req<RunSummary[]>(`/api/runs?script=${encodeURIComponent(script)}&limit=50`);
  getRun = (id: string) => this.req<RunDetail>(`/api/run/get?id=${encodeURIComponent(id)}`);
  stop = (run: string) => this.req("/api/run/stop", { run });
  /** Starts a running script again with its new code; its windows stay open. */
  restart = (run: string) => this.req("/api/run/restart", { run });
  /** Brings a running script's window forward (shows it if it was hidden). */
  showWindow = (label: string) => this.req("/api/window/show", { label });
  /** What to show for a script's window on another device. */
  window = (label: string) => this.req<WindowPage>(`/remote/window?label=${encodeURIComponent(label)}`);
  /** Says something for a script's window shown here. False without a connection. */
  tellWindow(label: string, msg: WindowMsg) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify({ label, msg }));
    return true;
  }
  /** Hears what the engine has for a script's window shown here. Returns a function that stops it. */
  onWindow(label: string, fn: (msg: WindowMsg) => void) {
    this.windows.set(label, fn);
    return () => {
      if (this.windows.get(label) === fn) this.windows.delete(label);
    };
  }
  answer = (run: string, id: number, value: unknown) => this.req("/api/run/answer", { run, id, value });
  /** Tells an agent something while it works (to steer it). */
  say = (run: string, message: string) => this.req("/api/run/say", { run, message });
  schedule = (script: string, every: string, params: Record<string, unknown>, enabled: boolean) =>
    this.req<Schedule>("/api/schedule", { script, every, params, enabled });
  settings = (workspace: string) => this.req<State>("/api/settings", { workspace });
  /** Carries on with an agent's work that failed or was stopped, as a new run; returns its id. */
  continueAgent = (run: string, harness: AgentPick) => this.req<{ run: string }>("/api/run/continue", { run, harness });
  /** Sends a message to the app's chat (the agent, with the app's tools); continues `conversation`. */
  chat = (harness: AgentPick, message: string, conversation?: string) =>
    this.req<{ run: string; conversation: string }>("/api/chat", { harness, message, conversation });
  /** Has the agent convert scripts in an older layout (in the chat). */
  updateScripts = (harness: AgentPick) => this.req<{ run: string; conversation: string }>("/api/update-scripts", { harness });
  /** Creates a script (in a package of its own, named from the prompt); with an agent, it starts writing it (`run` is that agent's run). */
  newScript = (prompt: string, harness?: AgentPick | null) =>
    this.req<{ id: string; run: string | null }>("/api/script", { prompt, harness });
  /** Has an agent change a script, in the background; returns the agent's run. */
  editWith = (script: string, harness: AgentPick, instructions: string) =>
    this.req<{ run: string }>("/api/edit-with", { script, harness, instructions });
  /** The models an agent offers, with their effort levels. */
  agentModels = (harness: string) => this.req<AgentModel[]>(`/api/agent-models?harness=${encodeURIComponent(harness)}`);
  /** Changes the name shown; history, schedule and settings stay. */
  renameScript = (script: string, name: string) => this.req("/api/script/rename", { script, name });
  renamePackage = (id: string, name: string) => this.req("/api/package/rename", { package: id, name });
  /** Moves a script to the trash; `trash` restores it. */
  deleteScript = (script: string) => this.req<{ trash: string }>("/api/script/delete", { script });
  restoreScript = (trash: string) => this.req<{ id: string }>("/api/script/restore", { trash });
  /** The files of a script's package (paths are package-relative); `main` is the script's own file. */
  packageFiles = (script: string) =>
    this.req<{ package: string; main: string; files: { path: string; size: number }[] }>(`/api/script/files?id=${encodeURIComponent(script)}`);
  /** A file's text, or `reason` it can't be shown. */
  readFile = (script: string, path: string) =>
    this.req<{ text: string | null; reason?: string }>(`/api/script/file?id=${encodeURIComponent(script)}&path=${encodeURIComponent(path)}`);
  /** Saves a file of the script's package; `error` says why the script doesn't load, if it doesn't. */
  writeFile = (script: string, path: string, text: string) => this.req<{ error: string | null }>("/api/script/file", { script, path, text });
  aiClients = () => this.req<import("./AiConnect").AiClient[]>("/api/ai");
  connectAi = (id: string) => this.req<import("./AiConnect").AiClient[]>("/api/ai/connect", { id });
  remote = () => this.req<Remote>("/api/remote");
  setRemote = (on: boolean) => this.req<Remote>("/api/remote", { on });
  /** Opens the Tailscale page that is waiting for the person. */
  openRemotePage = () => this.req("/api/remote/open", {});
  /** An address that adds the device opening it. */
  invite = () => this.req<{ url: string; until: number }>("/api/remote/invite", {});
  cancelInvite = () => this.req<Remote>("/api/remote/cancel-invite", {});
  removeDevice = (device: string) => this.req<Remote>("/api/remote/remove", { device });
  signOutRemote = () => this.req<Remote>("/api/remote/sign-out", {});
  /** Takes this device off (on another device). */
  leave = () => this.req("/remote/leave", {});
  /** In VS Code or Cursor if installed, else the system's default app for .ts files. */
  open = async (script: string) => {
    const r = await this.req<{ path: string; editor: boolean }>("/api/open", { script });
    if (!r.editor && isTauri()) await (await import("@tauri-apps/plugin-opener")).openPath(r.path);
  };
  /** Shows the script's file, selected, in Explorer (Finder, or the Linux file manager). */
  reveal = async (script: string) => {
    const { path } = await this.req<{ path: string }>("/api/script/path", { script });
    if (isTauri()) await (await import("@tauri-apps/plugin-opener")).revealItemInDir(path);
  };
  savePresets = (script: string, presets: Preset[]) => this.req<{ presets: Preset[] }>("/api/presets", { script, presets });
  setStartup = (script: string, on: boolean, params: Record<string, unknown>) => this.req("/api/startup", { script, on, params });
  setAlwaysOn = (script: string, on: boolean, params: Record<string, unknown>) => this.req("/api/always-on", { script, on, params });

  listen(onMsg: (m: Exclude<ServerMsg, { type: "window" }>) => void, onStatus: (up: boolean) => void) {
    let closed = false;
    const open = () => {
      const ws = (this.socket = new WebSocket(`${this.conn.base.replace(/^http/, "ws")}/ws${this.conn.token && `?token=${this.conn.token}`}`));
      ws.onopen = () => onStatus(true);
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data) as ServerMsg;
        if (m.type === "window") this.windows.get(m.label)?.(m.msg);
        else onMsg(m);
      };
      ws.onclose = (e) => {
        // This device was removed on the computer: loading again says so.
        if (e.code === 4401) return location.reload();
        onStatus(false);
        if (!closed) setTimeout(open, 1000);
      };
    };
    open();
    return () => {
      closed = true;
      this.socket?.close();
    };
  }
}

/** Pick a file or folder with the OS dialog. Null if cancelled or not in the app. */
export async function pickPath(kind: "file" | "folder", title?: string): Promise<string | null> {
  if (!isTauri()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const r = await open({ directory: kind === "folder", multiple: false, title });
  return typeof r === "string" ? r : null;
}
