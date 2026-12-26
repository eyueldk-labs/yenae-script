/**
 * @yenae/script: the SDK that Yenae Script scripts import.
 *
 *   import { defineScript, ask, show, window, tray, hotkey, notify, clipboard } from "@yenae/script";
 *
 *   export default defineScript({
 *     name: "Say hello",
 *     params: { who: { label: "Who", default: "world" } },
 *     async run({ params }) {
 *       show({ markdown: `# Hello ${params.who}` });
 *     },
 *   });
 *
 * Eight functions, each taking one options object (a plain string where it is the obvious
 * common case). New features are new options, not new functions.
 *
 * The app reads `name`, `description`, `params` and `schedule` without calling `run`, and
 * builds a form from `params`. Keep real work inside `run`.
 *
 * This file has no dependencies and works outside the app too: run it with
 * `bun src/index.ts --who=you`; questions and results use the terminal.
 */

// ---------------------------------------------------------------- fields (params and ask)

type Option = string | { value: string; label: string };

interface FieldBase {
  /** Shown above the input (a param defaults to its key). */
  label?: string;
  /** A hint under the input. */
  description?: string;
  /** May be left empty: the value is then `undefined`. */
  optional?: boolean;
}

export type TextField = FieldBase & { type?: "text"; default?: string; placeholder?: string; multiline?: boolean };
/** A password, API key or token: hidden in the form and never kept in run history. */
export type SecretField = FieldBase & { type: "secret"; default?: string; placeholder?: string };
export type NumberField = FieldBase & { type: "number"; default?: number; min?: number; max?: number };
export type BooleanField = FieldBase & { type: "boolean"; default?: boolean };
export type SelectField = FieldBase & { type: "select"; options: readonly Option[]; default?: string };
export type PathField = FieldBase & { type: "file" | "folder"; default?: string };

/** One input: a form field in `params`, or a question for `ask`. */
export type Field = TextField | SecretField | NumberField | BooleanField | SelectField | PathField;
export type FieldType = NonNullable<Field["type"]>;
export const FIELD_TYPES: readonly FieldType[] = ["text", "secret", "number", "boolean", "select", "file", "folder"];

type OptionValue<O> = O extends { value: infer V } ? V : O;
type BaseValue<F> = F extends { type: "number" }
  ? number
  : F extends { type: "boolean" }
    ? boolean
    : F extends { type: "select"; options: readonly (infer O)[] }
      ? OptionValue<O>
      : string;
/** The value a field gives: `{ type: "number" }` gives a number, a select one of its options. */
export type FieldValue<F> = BaseValue<F> | (F extends { optional: true; default?: undefined } ? (F extends { type: "boolean" } ? never : undefined) : never);

export type Fields = Record<string, Field>;
export type FieldValues<P extends Fields> = { [K in keyof P]: FieldValue<P[K]> };

/** How the app stores a field (what it draws the form from). */
export type ParamKind = "text" | "number" | "boolean" | "select" | "file" | "folder";

export interface ParamSpec {
  kind: ParamKind;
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

const options = (list: readonly Option[]) => list.map((o) => (typeof o === "string" ? { value: o, label: o } : { value: String(o.value), label: String(o.label ?? o.value) }));

/** A field as the app stores it. Throws a plain error for anything that isn't a field. */
export function fieldSpec(key: string, field: Field): ParamSpec {
  if (isOldParam(field)) throw oldApi(`${key}: text(), number(), select() and the other field builders`);
  if (!field || typeof field !== "object" || Array.isArray(field)) throw new Error(`"${key}" isn't a field. Write it as an object, like { type: "text", label: "Name" }.`);
  const type = field.type ?? "text";
  if (!FIELD_TYPES.includes(type)) throw new Error(`"${key}" has type "${type}". Use one of: ${FIELD_TYPES.join(", ")}.`);
  const f = field as Field & Record<string, any>;
  const base = { label: f.label, description: f.description, default: f.default, optional: f.optional || undefined };
  let spec: ParamSpec;
  if (type === "select") {
    if (!Array.isArray(f.options) || f.options.length === 0) throw new Error(`"${key}" is a select, so it needs options: ["a", "b"].`);
    spec = { kind: "select", options: options(f.options) };
  } else if (type === "secret") spec = { kind: "text", secret: true, placeholder: f.placeholder };
  else if (type === "number") spec = { kind: "number", min: f.min, max: f.max };
  else if (type === "text") spec = { kind: "text", placeholder: f.placeholder, multiline: f.multiline };
  else spec = { kind: type };
  return Object.fromEntries(Object.entries({ ...spec, ...base }).filter(([, v]) => v !== undefined)) as unknown as ParamSpec;
}

// ---------------------------------------------------------------- scripts

/** How often a script runs: an interval, or a cron for set times. */
export type Schedule =
  | {
      /** "30s", "10m", "2h", "1d" */
      every: string;
      cron?: never;
    }
  | {
      /** Minute, hour, day, month, weekday, in the computer's time zone: "0 9 * * 1-5" is weekdays at 9:00. */
      cron: string;
      every?: never;
    };

/** Icons a script can show in the app (and in its tray icon). Without one, the app draws the name's first letter. */
export const ICONS = [
  "archive", "bell", "book", "bookmark", "bot", "box", "calendar", "camera", "chart", "check", "clock", "cloud",
  "code", "copy", "cpu", "database", "dollar", "download", "drive", "file", "file-text", "film", "flame", "folder",
  "git", "globe", "heart", "home", "image", "key", "languages", "link", "list", "lock", "mail", "map", "message",
  "monitor", "moon", "music", "package", "pen", "phone", "play", "printer", "puzzle", "refresh", "rocket",
  "scissors", "search", "send", "server", "settings", "shield", "shopping", "sparkles", "star", "sun", "table",
  "terminal", "timer", "trash", "upload", "user", "users", "wand", "wifi", "wrench", "zap",
] as const;
export type IconName = (typeof ICONS)[number];

export interface ScriptMeta {
  name: string;
  description?: string;
  /** One of ICONS, shown on the script's tile in the app. */
  icon?: IconName;
  params: Record<string, ParamSpec>;
  /** A suggested schedule. The user turns it on in the app. */
  schedule?: Schedule;
  /** The file defineScript was called in (for the app's editor and Show in folder). */
  file?: string;
}

/** A Zod object schema (zod 4), as an alternative to plain fields for a script's form. */
export interface ZodObjectLike<T = Record<string, unknown>> {
  _zod: unknown;
  safeParse(v: unknown): { success: true; data: T } | { success: false; error: unknown };
  /** Type marker only. */
  _output?: T;
}

export interface ScriptOptions<P extends Fields | ZodObjectLike = Fields> {
  name: string;
  description?: string;
  /** The tile icon in the app, e.g. "download". See ICONS. */
  icon?: IconName;
  /**
   * The form: fields as plain objects (`{ type: "folder", label: "Photos" }`), or a Zod
   * object schema. With Zod, `.meta({ title: "Label" })` names a field, `.describe()` adds a
   * hint, and `.meta({ kind: "folder" | "file" | "secret" })` picks the input.
   */
  params?: P;
  schedule?: Schedule;
  /** The script itself: gets `{ params }`, the form's values (typed from `params`). */
  run: (context: RunContext<P extends ZodObjectLike<infer T> ? T : P extends Fields ? FieldValues<P> : never>) => unknown | Promise<unknown>;
}

/** What `run` gets. One object, so new things can be added beside `params` later. */
export interface RunContext<V> {
  /** The form's values. */
  params: V;
}

/**
 * `run`'s argument. Reading a field straight off it (the old `run({ name })`) throws a
 * message that says how to update the script, rather than giving undefined.
 */
function runContext(values: Record<string, unknown>): RunContext<Record<string, unknown>> {
  return new Proxy({ params: values }, {
    get(target, key, receiver) {
      if (typeof key === "string" && key !== "params" && Object.hasOwn(values, key)) throw oldApi(`run({ ${key} }) (the values are under params now: run({ params }) and params.${key})`);
      return Reflect.get(target, key, receiver);
    },
  });
}

export const DEFINITION = Symbol.for("yenae-script.definition");

export interface DefinedScript {
  [DEFINITION]: true;
  meta: ScriptMeta;
  run: (values: Record<string, unknown>) => unknown | Promise<unknown>;
}

export function defineScript<const P extends Fields | ZodObjectLike = {}>(def: ScriptOptions<P>): DefinedScript {
  const caller = callerFile();
  const old = def as unknown as Record<string, unknown>;
  if (old.page || old.actions) throw oldApi("page and actions (a script's window is now window({ view }) inside run)");
  const zod = isZod(def.params) ? def.params : null;
  const params: Record<string, ParamSpec> = zod ? zodToSpecs(zodModule(caller), zod) : {};
  if (!zod) for (const [key, field] of Object.entries((def.params ?? {}) as Fields)) params[key] = fieldSpec(key, field);
  const run = (values: Record<string, unknown>) => (def.run as (c: RunContext<Record<string, unknown>>) => unknown)(runContext(values));
  const script: DefinedScript = {
    [DEFINITION]: true,
    meta: {
      name: def.name,
      description: def.description,
      icon: def.icon,
      params,
      schedule: def.schedule,
      file: caller?.replace(/^file:\/\//, ""),
    },
    // With Zod, values are checked (and converted) by the schema before the script sees them.
    run: zod
      ? (values) => {
          const r = zod.safeParse(values);
          if (!r.success) throw new InputError(zodIssues(r.error, params));
          return run(r.data as Record<string, unknown>);
        }
      : run,
  };
  // Run directly with `bun file.ts`: no app host, so run with CLI args.
  // (Not under `bun test`, which makes the test file the main module.)
  if (!host() && process.env.NODE_ENV !== "test" && isMainModule(caller)) {
    queueMicrotask(() => runStandalone(script));
  }
  return script;
}

// ---------------------------------------------------------------- the old API

/** The start of every error about the old API, so the app can offer to update the script. */
export const OLD_API = "This script uses the old Yenae Script API";

function oldApi(what: string) {
  return new Error(`${OLD_API}: ${what}. Ask the AI to update it to the new SDK (see "Updating old scripts" in AGENTS.md).`);
}

function isOldParam(v: unknown): boolean {
  return !!v && typeof v === "object" && "spec" in v && typeof (v as any).label === "function";
}

const removed = (what: string) => () => {
  throw oldApi(what);
};

/** @deprecated Fields are plain objects now: `{ type: "text", label: "Name" }`. */
export const text = removed("text()");
/** @deprecated Fields are plain objects now: `{ type: "secret", label: "API key" }`. */
export const secret = removed("secret()");
/** @deprecated Fields are plain objects now: `{ type: "number", min: 1 }`. */
export const number = removed("number()");
/** @deprecated Fields are plain objects now: `{ type: "boolean" }`. */
export const boolean = removed("boolean()");
/** @deprecated Fields are plain objects now: `{ type: "select", options: ["a", "b"] }`. */
export const select = removed("select()");
/** @deprecated Fields are plain objects now: `{ type: "file" }`. */
export const file = removed("file()");
/** @deprecated Fields are plain objects now: `{ type: "folder" }`. */
export const folder = removed("folder()");

// ---------------------------------------------------------------- zod

function isZod(p: unknown): p is ZodObjectLike {
  return !!p && typeof p === "object" && "_zod" in p && typeof (p as any).safeParse === "function";
}

/** The script's own Zod (from its package), so this SDK needs no copy of it. */
function zodModule(scriptFile: string | undefined): any {
  for (const from of [scriptFile && scriptFile.replace(/[\\/][^\\/]*$/, ""), process.cwd()]) {
    if (!from) continue;
    try {
      return require(Bun.resolveSync("zod", from));
    } catch {}
  }
  throw new Error("This script's form uses Zod, but Zod isn't installed in its package. Run: bun add zod");
}

/** A value in the form that isn't right: the person fixes it, not the script. */
export class InputError extends Error {
  override name = "InputError";
}

/** "Send to: Invalid email address", one line per problem, in the form's words. */
function zodIssues(error: any, specs: Record<string, ParamSpec>) {
  const issues: { path?: PropertyKey[]; message: string }[] = error?.issues ?? [];
  if (!issues.length) return String(error);
  return issues
    .map((i) => {
      const key = String(i.path?.[0] ?? "");
      const label = specs[key]?.label ?? key;
      return label ? `${label}: ${i.message}` : i.message;
    })
    .join("\n");
}

/** A Zod object schema as the app's form fields, by way of JSON Schema. */
function zodToSpecs(z: any, schema: ZodObjectLike): Record<string, ParamSpec> {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
  const required = new Set<string>(json.required ?? []);
  const out: Record<string, ParamSpec> = {};
  for (const [key, raw] of Object.entries<any>(json.properties ?? {})) {
    // An optional field may come as anyOf [type, null].
    const p = raw.anyOf?.find((x: any) => x.type && x.type !== "null") ?? raw;
    const base = { label: raw.title ?? p.title, description: raw.description ?? p.description, default: raw.default ?? p.default, optional: !required.has(key) && raw.default === undefined };
    const meta = raw.kind ?? p.kind;
    let spec: ParamSpec;
    if (p.enum) spec = { kind: "select", options: p.enum.map((v: unknown) => ({ value: String(v), label: String(v) })) };
    else if (p.type === "number" || p.type === "integer") spec = { kind: "number", min: p.minimum, max: p.maximum };
    else if (p.type === "boolean") spec = { kind: "boolean" };
    else if (meta === "file" || meta === "folder") spec = { kind: meta };
    else spec = { kind: "text", secret: meta === "secret" || undefined, multiline: raw.multiline ?? p.multiline, placeholder: raw.placeholder ?? p.placeholder };
    out[key] = Object.fromEntries(Object.entries({ ...spec, ...base }).filter(([, v]) => v !== undefined)) as ParamSpec;
  }
  return out;
}

// ---------------------------------------------------------------- host

/** Implemented by the app's runner. Scripts never call this directly. */
export interface Host {
  ask(request: AskRequest): Promise<unknown>;
  show(item: ShowItem): void;
  /** Windows, tray icons, hotkeys and notifications. Only inside the app. */
  ui?: {
    /** Sends a command to the app; resolves with its result or rejects with its error. */
    send(cmd: UiCommand): Promise<unknown>;
    /** Every event from the app (a window closed, a call from a view, a tray click…). */
    listen(fn: (event: UiEvent) => void): void;
    /** +1 while a window, tray icon or hotkey is open: the script keeps running. */
    hold(delta: 1 | -1): void;
  };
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

/** Window options as sent to the app (paths made absolute, functions left out). */
export interface WindowSpec {
  view?: string;
  /** Which export of the view file is the component (default: "default"). */
  viewExport?: string;
  html?: string;
  url?: string;
  title?: string;
  size?: [number, number];
  minSize?: [number, number];
  at?: Position;
  frame?: boolean;
  transparent?: boolean;
  onTop?: boolean;
  resizable?: boolean;
  skipTaskbar?: boolean;
  visible?: boolean;
  runInBackground?: boolean;
  theme?: boolean;
  state?: unknown;
  /** The id the script gave it: the next run that opens it takes this window over. */
  shared?: string;
}

export interface TraySpec {
  icon?: { name: string } | { path: string };
  tooltip?: string;
  menu?: ({ label: string; enabled?: boolean; checked?: boolean } | { separator: true })[];
}

/** SDK -> app. `id` names the window, tray icon or hotkey within this run. */
export type UiCommand =
  | { op: "window.open"; id: string; options: WindowSpec }
  | { op: "window.set"; id: string; options: Partial<WindowSpec> }
  | { op: "window.emit"; id: string; name: string; data: unknown }
  | { op: "window.reply"; id: string; call: number; value?: unknown; error?: string }
  | { op: "window.focus"; id: string }
  | { op: "window.close"; id: string }
  | { op: "tray.open"; id: string; options: TraySpec }
  | { op: "tray.set"; id: string; options: TraySpec }
  | { op: "tray.close"; id: string }
  | { op: "hotkey.open"; id: string; keys: string }
  | { op: "hotkey.close"; id: string }
  | { op: "notify"; title: string; body?: string }
  | { op: "clipboard"; text?: string };

/** App -> SDK. */
export type UiEvent =
  | { id: string; kind: "closed" }
  | { id: string; kind: "hidden" }
  | { id: string; kind: "call"; call: number; name: string; data: unknown }
  | { id: string; kind: "emit"; name: string; data: unknown }
  | { id: string; kind: "click" }
  | { id: string; kind: "menu"; item: number }
  | { id: string; kind: "press" };

export const HOST = Symbol.for("yenae-script.host");

function host(): Host | undefined {
  return (globalThis as any)[HOST];
}

const NEEDS_APP = "Windows, tray icons, hotkeys and the clipboard need the Yenae Script app. Run this script from the app.";

function ui() {
  const u = host()?.ui;
  if (!u) throw new Error(NEEDS_APP);
  if (!listening.has(u)) {
    listening.add(u);
    u.listen((e) => handles.get(e.id)?.(e));
  }
  return u;
}
const listening = new WeakSet<object>();
/** Open handles: id -> what to do with their events. */
const handles = new Map<string, (e: UiEvent) => void>();
let nextHandle = 1;

/** The file that called into the SDK, from the stack trace. */
function callerFile(): string | undefined {
  const lines = (new Error().stack ?? "").split("\n").slice(1);
  for (const line of lines) {
    const loc = line.replace(/^\s*at\s+/, "").replace(/^.*?\((.*)\)\s*$/, "$1");
    const m = /^(?:file:\/\/)?(.+?):\d+:\d+$/.exec(loc.trim());
    if (!m) continue;
    const f = m[1]!;
    if (!/[\\/]index\.ts$/.test(f) || !/(yenae-script|sdk|@yenae[\\/]script)[\\/](src[\\/])?index\.ts$/.test(f)) return f;
  }
}

/** A path the script gave, relative to the script's own file. */
function fromCaller(path: string, caller: string | undefined): string {
  if (/^([a-zA-Z]:[\\/]|[\\/])/.test(path) || !caller) return path;
  const dir = caller.replace(/^file:\/\//, "").replace(/[\\/][^\\/]*$/, "");
  return `${dir}/${path.replace(/^\.\//, "")}`;
}

/** True when the script calling defineScript was started directly (`bun my-script.ts`). */
function isMainModule(caller: string | undefined): boolean {
  const main = (globalThis as any).Bun?.main ?? process.argv[1];
  if (!caller || typeof main !== "string") return false;
  const norm = (s: string) => s.replace(/\\/g, "/").toLowerCase();
  return norm(main) === norm(caller);
}

// ---------------------------------------------------------------- ask

/**
 * Asks the person something while the script runs and waits for the answer.
 *
 *   await ask("Your name")                                          // string
 *   await ask({ label: "Delete 12 files?", type: "boolean" })       // boolean
 *   await ask({ label: "Size", type: "select", options: ["s", "l"] }) // "s" | "l"
 */
export function ask(question: string): Promise<string>;
export function ask<const F extends Field>(question: F & { label: string }): Promise<FieldValue<F>>;
export async function ask(question: string | (Field & { label: string })): Promise<unknown> {
  const field: Field & { label: string } = typeof question === "string" ? { label: question } : question;
  if (!field || typeof field.label !== "string" || !field.label) throw new Error('ask() needs a question: ask("Your name") or ask({ label: "Your name" }).');
  const spec = fieldSpec("question", field);
  const message = field.label;
  let req: AskRequest;
  if (spec.kind === "boolean") req = { kind: "confirm", message, default: spec.default as boolean | undefined };
  else if (spec.kind === "select") req = { kind: "select", message, options: spec.options!, default: spec.default as string | undefined };
  else if (spec.kind === "number") req = { kind: "number", message, default: spec.default as number | undefined, min: spec.min, max: spec.max };
  else if (spec.kind === "file" || spec.kind === "folder") req = { kind: spec.kind, message, default: spec.default as string | undefined };
  else req = { kind: "text", message, default: spec.default as string | undefined, secret: spec.secret, multiline: spec.multiline, placeholder: spec.placeholder };
  req = Object.fromEntries(Object.entries(req).filter(([, v]) => v !== undefined)) as AskRequest;
  const h = host();
  const answer = h ? await h.ask(req) : terminalAsk(req);
  if (req.kind === "number") {
    const n = typeof answer === "number" ? answer : Number(answer);
    if (answer === "" || answer == null || Number.isNaN(n)) {
      if (field.optional) return undefined;
      throw new InputError(`"${message}" needs a number.`);
    }
    return n;
  }
  if (req.kind === "confirm") return answer === true || answer === "true";
  if ((answer === "" || answer == null) && field.optional) return undefined;
  return answer == null ? "" : String(answer);
}

// The old ask.text(), ask.select()… are gone: ask({ … }) does all of them.
for (const k of ["text", "select", "confirm", "file", "folder"]) (ask as any)[k] = removed(`ask.${k}() (use ask({ … }))`);

// ---------------------------------------------------------------- show

export interface ShowOptions {
  /** A heading above what follows. */
  title?: string;
  text?: string;
  markdown?: string;
  /** Rows: one object per row, its keys are the columns. */
  table?: Record<string, unknown>[];
  /** Any value, shown as readable JSON. */
  json?: unknown;
}

/**
 * Shows a result in the app (kept in the run's history).
 *
 *   show("Done")
 *   show({ markdown: "# Report" })
 *   show({ title: "Biggest files", table: rows })
 */
export function show(what: string | ShowOptions): void {
  if (typeof what === "string") return emit({ kind: "text", text: what });
  if (!what || typeof what !== "object" || Array.isArray(what)) return emit({ kind: "text", text: JSON.stringify(what, null, 2) ?? String(what) });
  const known = ["title", "text", "markdown", "table", "json"].some((k) => k in what);
  if (!known) return emit({ kind: "markdown", markdown: "```json\n" + JSON.stringify(what, null, 2) + "\n```" });
  if (what.title) emit({ kind: "markdown", markdown: `### ${what.title}` });
  if (what.text !== undefined) emit({ kind: "text", text: String(what.text) });
  if (what.markdown !== undefined) emit({ kind: "markdown", markdown: String(what.markdown) });
  if (what.table !== undefined) emit({ kind: "table", rows: Array.isArray(what.table) ? what.table : [] });
  if (what.json !== undefined) emit({ kind: "markdown", markdown: "```json\n" + JSON.stringify(what.json, null, 2) + "\n```" });
}

for (const k of ["text", "markdown", "table"]) (show as any)[k] = removed(`show.${k}() (use show({ ${k}: … }))`);

function emit(item: ShowItem) {
  const h = host();
  if (h) return h.show(item);
  if (item.kind === "text") console.log(item.text);
  else if (item.kind === "markdown") console.log(item.markdown);
  else console.table(item.rows);
}

// ---------------------------------------------------------------- window

/** Where a window opens: a corner or the centre of the screen, at the mouse, or a point. */
export type Position = "center" | "top-left" | "top-right" | "bottom-left" | "bottom-right" | "cursor" | { x: number; y: number };

/** A React component a script imports from a .tsx file (it runs in the window, not in the script). */
export type ViewComponent = ((props: any) => unknown) & { [VIEW]?: ViewRef };

/** Marks what a script imports from a view file: the file and the export it names. */
export const VIEW = Symbol.for("yenae-script.view");
export interface ViewRef {
  file: string;
  export: string;
}

/** The view file and export a window shows. */
function viewRef(view: string | ViewComponent, caller: string | undefined): ViewRef {
  if (typeof view === "string") return { file: fromCaller(view, caller), export: "default" };
  const ref = typeof view === "function" ? view[VIEW] : undefined;
  if (!ref) throw new Error('A window\'s view is a component imported from a .tsx file (one without defineScript), or its path: window({ view: "./timer.tsx" }).');
  return ref;
}

export interface WindowOptions<S = unknown> {
  /**
   * The window's React component: imported from a .tsx file (`import Timer from "./timer"`,
   * then `view: Timer`), or that file's path ("./timer.tsx", its default export).
   */
  view?: string | ViewComponent;
  /** Or a plain HTML file next to the script. */
  html?: string;
  /** Or any web address (gets no `state`, `api` or events). */
  url?: string;
  /**
   * Windows of a script with the same id are one window. Opening it again updates the one
   * that is open, also when a new run of the script does it: the window stays where it is,
   * the new run takes it over, and for the earlier run it counts as closed. Without an id,
   * only the same run finds its window again (by its view, html or url).
   */
  id?: string;
  title?: string;
  /** [width, height] in pixels. */
  size?: [number, number];
  minSize?: [number, number];
  at?: Position;
  /** false: no title bar or border (mark a drag area with `data-drag`). */
  frame?: boolean;
  transparent?: boolean;
  onTop?: boolean;
  resizable?: boolean;
  /** Keep it out of the taskbar. */
  skipTaskbar?: boolean;
  /** false: open hidden, show later with `win.set({ visible: true })`. */
  visible?: boolean;
  /**
   * true: closing the window only hides it and the script keeps running. The person gets it
   * back from the app (the script's "Its windows"), or the script shows it with `win.set({ visible: true })`.
   */
  runInBackground?: boolean;
  /** false: none of the app's styles (bring your own). */
  theme?: boolean;
  /** What the view gets from `useScript().state`. */
  state?: S;
  /** Functions the view can call: `useScript().api.name(data)`. They run here, in the script. */
  api?: Record<string, (data?: any) => unknown>;
  onClose?: () => void;
}

type Settable<S> = Pick<WindowOptions<S>, "title" | "size" | "minSize" | "at" | "onTop" | "resizable" | "skipTaskbar" | "visible" | "state">;

export interface WindowHandle<S = unknown> {
  readonly id: string;
  /** The latest state sent to the view. */
  readonly state: S | undefined;
  readonly visible: boolean;
  /** Changes options; `state` is merged into the current state and sent to the view. */
  set(options: Settable<Partial<S> & S>): void;
  focus(): void;
  /** Sends an event to the view (`useScript().on(name, fn)`). */
  emit(name: string, data?: unknown): void;
  /** Listens for events from the view (`useScript().emit(name, data)`). Returns a function that stops listening. */
  on(name: string, fn: (data: any) => void): () => void;
  /** The window's own api, callable from the script too. */
  readonly api: Record<string, (data?: any) => unknown>;
  close(): Promise<void>;
  /** Resolves when the window has closed (by the person or by close()). With `runInBackground`, only close() closes it. */
  readonly closed: Promise<void>;
}

/** This run's windows by id, from the moment they are asked for. */
const windows = new Map<string, { win: Promise<WindowHandle<any>>; renew(options: WindowOptions<any>): void }>();

/**
 * Opens a window: a React view, an HTML file or a web address.
 *
 *   const win = await window({ view: "./timer.tsx", size: [240, 96], onTop: true, state, api });
 */
export async function window<S = unknown>(options: WindowOptions<S>): Promise<WindowHandle<S>> {
  const caller = callerFile();
  const u = ui();
  const sources = [options.view, options.html, options.url].filter(Boolean);
  if (sources.length !== 1) throw new Error("A window needs one of view, html or url: window({ view: \"./my-view.tsx\" }).");
  const view = options.view ? viewRef(options.view, caller) : undefined;
  const key = options.id ?? (view ? `${view.file}#${view.export}` : String(sources[0]));
  const existing = windows.get(key);
  if (existing) {
    const win = await existing.win;
    existing.renew(options);
    const { state, ...rest } = options;
    win.set({ ...pickSettable(rest), visible: true, ...(state !== undefined ? { state } : {}) });
    win.focus();
    return win as WindowHandle<S>;
  }
  // Known before it is open, so asking again meanwhile doesn't make a second one.
  let opened!: Promise<WindowHandle<S>>;
  const renewed = { api: options.api ?? {}, onClose: options.onClose };
  const entry = {
    get win() {
      return opened;
    },
    renew(o: WindowOptions<any>) {
      if (o.api) renewed.api = o.api;
      if (o.onClose) renewed.onClose = o.onClose;
    },
  };
  windows.set(key, entry);
  const forget = () => {
    if (windows.get(key) === entry) windows.delete(key);
  };
  return (opened = openWindow(u, key, options, renewed, forget, caller, view));
}

async function openWindow<S>(
  u: ReturnType<typeof ui>,
  key: string,
  options: WindowOptions<S>,
  /** What opening it again can replace. */
  renewed: { api: NonNullable<WindowOptions["api"]>; onClose: WindowOptions["onClose"] },
  forget: () => void,
  caller: string | undefined,
  view: ViewRef | undefined,
): Promise<WindowHandle<S>> {
  const id = `w${nextHandle++}`;
  const listeners = new Map<string, Set<(d: any) => void>>();
  let state = options.state as S | undefined;
  let visible = options.visible !== false;
  let open = true;
  let markClosed!: () => void;
  const closed = new Promise<void>((r) => (markClosed = r));

  const spec: WindowSpec = {
    ...pickSettable(options),
    view: view?.file,
    viewExport: view?.export,
    html: options.html && fromCaller(options.html, caller),
    url: options.url,
    frame: options.frame,
    transparent: options.transparent,
    runInBackground: options.runInBackground,
    theme: options.theme,
    state,
    shared: options.id,
  };

  const end = () => {
    if (!open) return;
    open = false;
    handles.delete(id);
    forget();
    u.hold(-1);
    try {
      renewed.onClose?.();
    } finally {
      markClosed();
    }
  };

  // The view can talk before window() has returned (a fast view, or the shell answering
  // late): hold its calls and events until the script has its handle and set up listeners.
  let markReady!: () => void;
  const ready = new Promise<void>((r) => (markReady = r)).then(() => new Promise<void>((r) => setTimeout(r, 0)));

  handles.set(id, async (e) => {
    if (e.kind === "closed") return end();
    if (e.kind === "hidden") {
      visible = false;
      return;
    }
    await ready;
    if (e.kind === "emit") for (const fn of listeners.get(e.name) ?? []) fn(e.data);
    if (e.kind === "call") {
      try {
        const fn = renewed.api[e.name];
        if (typeof fn !== "function") throw new Error(`This window's api has no "${e.name}".`);
        const value = await fn(e.data);
        await u.send({ op: "window.reply", id, call: e.call, value: value === undefined ? null : value });
      } catch (err: any) {
        await u.send({ op: "window.reply", id, call: e.call, error: err?.message ?? String(err) }).catch(() => {});
      }
    }
  });
  u.hold(1);
  try {
    await u.send({ op: "window.open", id, options: clean(spec) });
  } catch (err) {
    end();
    throw err;
  }

  const handle: WindowHandle<S> = {
    id: key,
    get state() {
      return state;
    },
    get visible() {
      return visible;
    },
    set(opts) {
      if (!open) return;
      const next: Partial<WindowSpec> = pickSettable(opts as WindowOptions<S>);
      if (opts.visible !== undefined) visible = opts.visible;
      if (opts.state !== undefined) {
        state = isPlain(state) && isPlain(opts.state) ? ({ ...state, ...opts.state } as S) : (opts.state as S);
        next.state = state;
      }
      void u.send({ op: "window.set", id, options: clean(next) }).catch(() => {});
    },
    focus() {
      if (open) void u.send({ op: "window.focus", id }).catch(() => {});
    },
    emit(name, data) {
      if (open) void u.send({ op: "window.emit", id, name, data: data ?? null }).catch(() => {});
    },
    on(name, fn) {
      const set = listeners.get(name) ?? new Set();
      set.add(fn);
      listeners.set(name, set);
      return () => set.delete(fn);
    },
    get api() {
      return renewed.api;
    },
    async close() {
      if (!open) return;
      forget();
      await u.send({ op: "window.close", id }).catch(() => {});
      end();
    },
    closed,
  };
  markReady();
  return handle;
}

function pickSettable(o: Partial<WindowOptions<any>>): Partial<WindowSpec> {
  const { title, size, minSize, at, onTop, resizable, skipTaskbar, visible } = o;
  return clean({ title, size, minSize, at, onTop, resizable, skipTaskbar, visible });
}

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

// ---------------------------------------------------------------- tray

export type MenuItem = { label: string; onClick?: () => void; enabled?: boolean; checked?: boolean } | { separator: true };

export interface TrayOptions {
  /** A name from ICONS, or a PNG file next to the script ("./icon.png"). Defaults to the script's icon. */
  icon?: IconName | (string & {});
  tooltip?: string;
  /** The right-click menu. */
  menu?: MenuItem[];
  /** A left click on the icon. */
  onClick?: () => void;
}

export interface TrayHandle {
  /** Changes the icon, tooltip or menu. */
  set(options: TrayOptions): void;
  close(): Promise<void>;
  readonly closed: Promise<void>;
}

/** Adds the script's own icon to the system tray, with a menu. */
export async function tray(options: TrayOptions = {}): Promise<TrayHandle> {
  const caller = callerFile();
  const u = ui();
  const id = `t${nextHandle++}`;
  let current = options;
  let open = true;
  let markClosed!: () => void;
  const closed = new Promise<void>((r) => (markClosed = r));
  const spec = (o: TrayOptions): TraySpec =>
    clean({
      icon: o.icon === undefined ? undefined : (ICONS as readonly string[]).includes(o.icon) ? { name: o.icon } : { path: fromCaller(o.icon, caller) },
      tooltip: o.tooltip,
      menu: o.menu?.map((m) => ("separator" in m ? { separator: true as const } : clean({ label: m.label, enabled: m.enabled, checked: m.checked }))),
    });
  const end = () => {
    if (!open) return;
    open = false;
    handles.delete(id);
    u.hold(-1);
    markClosed();
  };
  handles.set(id, (e) => {
    if (e.kind === "click") current.onClick?.();
    else if (e.kind === "menu") {
      const item = current.menu?.[e.item];
      if (item && !("separator" in item)) item.onClick?.();
    } else if (e.kind === "closed") end();
  });
  u.hold(1);
  try {
    await u.send({ op: "tray.open", id, options: spec(options) });
  } catch (err) {
    end();
    throw err;
  }
  return {
    set(o) {
      if (!open) return;
      current = { ...current, ...o };
      void u.send({ op: "tray.set", id, options: spec(o) }).catch(() => {});
    },
    async close() {
      if (!open) return;
      await u.send({ op: "tray.close", id }).catch(() => {});
      end();
    },
    closed,
  };
}

// ---------------------------------------------------------------- hotkey

export interface HotkeyOptions {
  /** Like "Ctrl+Alt+P" or "Ctrl+Shift+Space". */
  keys: string;
  onPress: () => void;
}

export interface HotkeyHandle {
  close(): Promise<void>;
  readonly closed: Promise<void>;
}

/** A global shortcut: works while any program is in front. Throws if another program has the keys. */
export async function hotkey(options: HotkeyOptions): Promise<HotkeyHandle> {
  if (!options || typeof options.keys !== "string" || typeof options.onPress !== "function") throw new Error('hotkey() needs keys and onPress: hotkey({ keys: "Ctrl+Alt+P", onPress() { … } }).');
  const u = ui();
  const id = `k${nextHandle++}`;
  let open = true;
  let markClosed!: () => void;
  const closed = new Promise<void>((r) => (markClosed = r));
  const end = () => {
    if (!open) return;
    open = false;
    handles.delete(id);
    u.hold(-1);
    markClosed();
  };
  handles.set(id, (e) => {
    if (e.kind === "press") options.onPress();
    else if (e.kind === "closed") end();
  });
  u.hold(1);
  try {
    await u.send({ op: "hotkey.open", id, keys: options.keys });
  } catch (err) {
    end();
    throw err;
  }
  return {
    async close() {
      if (!open) return;
      await u.send({ op: "hotkey.close", id }).catch(() => {});
      end();
    },
    closed,
  };
}

// ---------------------------------------------------------------- notify

export interface NotifyOptions {
  title: string;
  body?: string;
}

/** A system notification. Outside the app it prints to the terminal. */
export async function notify(what: string | NotifyOptions): Promise<void> {
  const o = typeof what === "string" ? { title: what } : what;
  if (!o || !o.title) throw new Error('notify() needs a title: notify("Done") or notify({ title: "Done", body: "…" }).');
  const u = host()?.ui;
  if (!u) {
    console.log(o.body ? `${o.title}: ${o.body}` : o.title);
    return;
  }
  await u.send(clean({ op: "notify" as const, title: o.title, body: o.body }));
}

// ---------------------------------------------------------------- clipboard

export interface ClipboardOptions {
  /** Puts this text on the clipboard. Leave it out to read the clipboard instead. */
  text?: string;
}

/**
 * The system clipboard: `await clipboard()` reads its text, `await clipboard({ text })` copies.
 * Reading gives "" when the clipboard holds no text.
 */
export async function clipboard(): Promise<string>;
export async function clipboard(options: ClipboardOptions & { text: string }): Promise<void>;
export async function clipboard(options?: ClipboardOptions): Promise<string | void>;
export async function clipboard(options: ClipboardOptions = {}): Promise<string | void> {
  if (typeof options !== "object" || options === null) throw new Error('clipboard() takes an options object: clipboard() reads, clipboard({ text: "…" }) copies.');
  const text = options.text;
  if (text !== undefined && typeof text !== "string") throw new Error("clipboard({ text }) needs text as a string.");
  const u = host()?.ui;
  if (!u) return terminalClipboard(text);
  const got = await u.send(clean({ op: "clipboard" as const, text }));
  if (text === undefined) return typeof got === "string" ? got : "";
}

/** Outside the app: the system's own clipboard commands. */
async function terminalClipboard(text?: string): Promise<string | void> {
  const { spawnSync } = await import("node:child_process");
  const os = process.platform;
  const tries: [string, string[]][] =
    os === "win32"
      ? [text === undefined ? ["powershell", ["-NoProfile", "-Command", "Get-Clipboard -Raw"]] : ["powershell", ["-NoProfile", "-Command", "$input | Set-Clipboard"]]]
      : os === "darwin"
        ? [text === undefined ? ["pbpaste", []] : ["pbcopy", []]]
        : text === undefined
          ? [["wl-paste", ["--no-newline"]], ["xclip", ["-selection", "clipboard", "-o"]], ["xsel", ["--clipboard", "--output"]]]
          : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];
  for (const [cmd, args] of tries) {
    const r = spawnSync(cmd, args, { input: text, encoding: "utf8" });
    if (r.error || r.status !== 0) continue;
    if (text === undefined) return os === "win32" ? r.stdout.replace(/\r?\n$/, "") : r.stdout;
    return;
  }
  throw new Error("Can't reach the clipboard here. Run the script in the Yenae Script app.");
}

// ---------------------------------------------------------------- standalone fallback

function terminalAsk(req: AskRequest): unknown {
  const p = (globalThis as any).prompt as ((m: string, d?: string) => string | null) | undefined;
  if (!p) throw new Error(`Cannot ask "${req.message}": no app and no terminal prompt.`);
  switch (req.kind) {
    case "confirm": {
      const a = p(`${req.message} (y/n)`, req.default ? "y" : "n");
      return /^y/i.test(a ?? "");
    }
    case "select": {
      req.options.forEach((o, i) => console.log(`  ${i + 1}. ${o.label}`));
      const a = Number(p(req.message, "1"));
      return req.options[Math.max(0, a - 1)]?.value;
    }
    case "number":
      return p(req.message, req.default === undefined ? undefined : String(req.default)) ?? "";
    case "text":
      return p(req.message, req.default) ?? "";
    default:
      return p(`${req.message} (path)`, req.default) ?? "";
  }
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    if (m) out[m[1]!] = m[2] ?? "true";
  }
  return out;
}

async function runStandalone(script: DefinedScript) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const values = coerceParams(script.meta.params, args);
    const result = await script.run(values);
    if (result !== undefined) console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  }
}

/** Fill defaults and convert strings to the field's type. Throws on a missing required value. */
export function coerceParams(specs: Record<string, ParamSpec>, input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(specs)) {
    let v = input[key];
    if (v === undefined || v === "") v = spec.default;
    if (v === undefined || v === "") {
      if (spec.kind === "boolean") v = false;
      else if (spec.optional) continue;
      else throw new Error(`Missing value for "${spec.label ?? key}"`);
    }
    if (spec.kind === "number") {
      const n = typeof v === "number" ? v : Number(v);
      if (Number.isNaN(n)) throw new Error(`"${spec.label ?? key}" must be a number`);
      v = n;
    } else if (spec.kind === "boolean") {
      v = v === true || v === "true" || v === "1" || v === "on";
    } else {
      v = String(v);
    }
    out[key] = v;
  }
  return out;
}
