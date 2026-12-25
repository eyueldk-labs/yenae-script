import type { AskRequest, ScriptMeta, ShowItem, UiCommand, UiEvent } from "@yenae/script";

/** Script process -> engine, over Bun IPC. */
export type ToEngine =
  | { t: "scripts"; scripts: { export: string; meta: ScriptMeta }[] }
  | { t: "ask"; id: number; request: AskRequest }
  | { t: "show"; item: ShowItem }
  | { t: "error"; message: string }
  /** A window, tray icon, hotkey or notification (answered with uiDone). */
  | { t: "ui"; id: number; cmd: UiCommand }
  /** run() returned and nothing (no window, tray icon or hotkey) keeps the script open. */
  | { t: "done" };

/** Engine -> script process. */
export type ToRunner =
  | { t: "answer"; id: number; value: unknown }
  | { t: "uiDone"; id: number; value?: unknown; error?: string }
  | { t: "uiEvent"; event: UiEvent };

/**
 * What a script's process does, as its host tells the engine (see host.ts).
 * `code` is null when a signal ended it.
 */
export type RunMessage =
  | { t: "ipc"; run: string; msg: ToEngine }
  | { t: "out"; run: string; stream: "out" | "err"; text: string }
  | { t: "exit"; run: string; code: number | null };

/** Host -> engine. `welcome` answers `hello`; what `saved` missed follows it. */
export type FromHost = RunMessage | { t: "welcome"; saved: unknown } | { t: "paused" } | { t: "held" };

/**
 * Engine -> host. A later version's engine talks to an earlier version's host while that
 * one's scripts finish: add messages, don't change what these mean.
 */
export type ToHost =
  | { t: "hello"; token: string }
  | { t: "spawn"; run: string; cmd: string[]; cwd: string; env: Record<string, string> }
  | { t: "send"; run: string; msg: ToRunner }
  | { t: "kill"; run: string }
  /** Keep what scripts say from here on, for the next engine. */
  | { t: "pause" }
  /** The engine is about to go: keep the scripts going and give `saved` to the next one. */
  | { t: "hold"; saved: unknown }
  /** The handover is off: deliver what was kept. */
  | { t: "resume" }
  /** The engine that took over works: what was kept for another try can go. */
  | { t: "settled" }
  /** End every script, then the host. */
  | { t: "quit" };

/** How an engine finds a host: `<data>/hosts/<id>.json`. */
export interface HostRecord {
  pid: number;
  port: number;
  token: string;
}
