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
