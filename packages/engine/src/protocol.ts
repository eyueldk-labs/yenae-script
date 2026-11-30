import type { AskRequest, ScriptMeta, ShowItem } from "@yenae/script";

/** Script process -> engine, over Bun IPC. */
export type ToEngine =
  | { t: "scripts"; scripts: { export: string; meta: ScriptMeta }[] }
  | { t: "ask"; id: number; request: AskRequest }
  | { t: "show"; item: ShowItem }
  | { t: "error"; message: string }
  | { t: "page"; state: unknown }
  | { t: "actionDone"; id: number; value?: unknown; error?: string }
  | { t: "done" };

/** Engine -> script process. */
export type ToRunner = { t: "answer"; id: number; value: unknown } | { t: "action"; id: number; name: string; data: unknown };
