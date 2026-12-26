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
  /** A running script's windows (hidden: closed by the person, still there to bring back). */
  windows?: { label: string; title: string; hidden?: boolean }[];
}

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
  | { type: "event"; runId: string; event: RunEvent };

export const isTauri = () => "__TAURI_INTERNALS__" in window;

export interface Conn {
  base: string;
  token: string;
}

/** In the app, ask Tauri where the engine is. In a browser (dev), read ?engine=&token=. */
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
  constructor(private conn: Conn) {}

  get token() {
    return this.conn.token;
  }

  private async req<T>(path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.conn.base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${this.conn.token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      // fetch only says "Failed to fetch"; the cause is almost always the engine being down.
      throw new Error("The engine isn't responding.");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data as T;
  }

  state = () => this.req<State>("/api/state");
  rescan = () => this.req<State>("/api/rescan", {});
  run = (script: string, params: Record<string, unknown>) => this.req<{ id: string }>("/api/run", { script, params });
  runs = (script: string) => this.req<RunSummary[]>(`/api/runs?script=${encodeURIComponent(script)}&limit=50`);
  getRun = (id: string) => this.req<RunDetail>(`/api/run/get?id=${encodeURIComponent(id)}`);
  stop = (run: string) => this.req("/api/run/stop", { run });
  /** Brings a running script's window forward (shows it if it was hidden). */
  showWindow = (label: string) => this.req("/api/window/show", { label });
  answer = (run: string, id: number, value: unknown) => this.req("/api/run/answer", { run, id, value });
  /** Tells an agent something while it works (to steer it). */
  say = (run: string, message: string) => this.req("/api/run/say", { run, message });
  schedule = (script: string, every: string, params: Record<string, unknown>, enabled: boolean) =>
    this.req<Schedule>("/api/schedule", { script, every, params, enabled });
  settings = (workspace: string) => this.req<State>("/api/settings", { workspace });
  /** Sends a message to the app's chat (the agent, with the app's tools); continues `conversation`. */
  chat = (harness: AgentPick, message: string, conversation?: string) =>
    this.req<{ run: string; conversation: string }>("/api/chat", { harness, message, conversation });
  /** Has the agent convert scripts in an older layout (in the chat). */
  updateScripts = (harness: AgentPick) => this.req<{ run: string; conversation: string }>("/api/update-scripts", { harness });
  /** Creates a script (in a package of its own); with an agent, it starts writing it (`run` is that agent's run). */
  newScript = (name: string, description: string, harness?: AgentPick | null) =>
    this.req<{ id: string; run: string | null }>("/api/script", { name, description, harness });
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

  listen(onMsg: (m: ServerMsg) => void, onStatus: (up: boolean) => void) {
    let ws: WebSocket | null = null;
    let closed = false;
    const open = () => {
      ws = new WebSocket(`${this.conn.base.replace(/^http/, "ws")}/ws?token=${this.conn.token}`);
      ws.onopen = () => onStatus(true);
      ws.onmessage = (e) => onMsg(JSON.parse(e.data));
      ws.onclose = () => {
        onStatus(false);
        if (!closed) setTimeout(open, 1000);
      };
    };
    open();
    return () => {
      closed = true;
      ws?.close();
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
