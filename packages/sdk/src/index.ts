/**
 * yenae-script: the small API that Yenae Script scripts import.
 *
 *   import { defineScript, text, folder, ask, show } from "@yenae/script";
 *
 *   export default defineScript({
 *     name: "Say hello",
 *     params: { who: text().default("world") },
 *     async run({ who }) {
 *       show.markdown(`# Hello ${who}`);
 *     },
 *   });
 *
 * The app reads `name`, `description`, `params` and `schedule` without calling
 * `run`, and builds a form from `params`. Keep real work inside `run`.
 *
 * This file has no dependencies and works outside the app too: run it with
 * `bun scripts/my-script.ts --who=you` and prompts fall back to the terminal.
 */

// ---------------------------------------------------------------- params

export type ParamKind = "text" | "number" | "boolean" | "select" | "file" | "folder";

export interface ParamSpec {
  kind: ParamKind;
  label?: string;
  description?: string;
  default?: unknown;
  optional?: boolean;
  /** text: placeholder; select: options */
  placeholder?: string;
  multiline?: boolean;
  secret?: boolean;
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
}

export class Param<T> {
  /** Type marker only; never set at runtime. */
  declare readonly _type: T;
  constructor(readonly spec: ParamSpec) {}
  label(label: string): Param<T> {
    return new Param<T>({ ...this.spec, label });
  }
  describe(description: string): Param<T> {
    return new Param<T>({ ...this.spec, description });
  }
  default(value: T): Param<T> {
    return new Param<T>({ ...this.spec, default: value });
  }
  optional(): Param<T | undefined> {
    return new Param<T | undefined>({ ...this.spec, optional: true });
  }
}

export const text = (opts: { placeholder?: string; multiline?: boolean; secret?: boolean } = {}) =>
  new Param<string>({ kind: "text", ...opts });
/** A password, API key or token: hidden in the form (with a button to show it) and never kept in run history. */
export const secret = (opts: { placeholder?: string } = {}) => new Param<string>({ kind: "text", secret: true, ...opts });
export const number = (opts: { min?: number; max?: number } = {}) =>
  new Param<number>({ kind: "number", ...opts });
export const boolean = () => new Param<boolean>({ kind: "boolean" });
export const select = <const V extends string>(options: readonly (V | { value: V; label: string })[]) =>
  new Param<V>({
    kind: "select",
    options: options.map((o) => (typeof o === "string" ? { value: o, label: o } : o)),
  });
export const file = () => new Param<string>({ kind: "file" });
export const folder = () => new Param<string>({ kind: "folder" });

export type Params = Record<string, Param<any>>;
export type ParamValues<P extends Params> = { [K in keyof P]: P[K]["_type"] };

// ---------------------------------------------------------------- scripts

export interface Schedule {
  /** "30s", "10m", "2h", "1d" */
  every: string;
}

/** Icons a script can show in the app. Without one, the app draws the name's first letter. */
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
  /** Present when the script has a page: its window options. */
  page?: { title?: string; width?: number; height?: number; onTop?: boolean };
}

/** A Zod object schema (zod 4), as an alternative to the builder for a script's form. */
export interface ZodObjectLike<T = Record<string, unknown>> {
  _zod: unknown;
  safeParse(v: unknown): { success: true; data: T } | { success: false; error: unknown };
  /** Type marker only. */
  _output?: T;
}

/** What a page gets: the latest state the script sent, and a way to call its actions. */
export interface PageProps<S = any> {
  /** What the script last sent with \`page.update(...)\` (undefined before it sends anything). */
  state: S | undefined;
  /** Calls one of the script's \`actions\` (in the running script, or on its own if it isn't running). */
  call: (action: string, data?: unknown) => Promise<unknown>;
}

/** A page: a React component the app shows in its own small window. */
export type PageRender<S = any> = (props: PageProps<S>) => unknown;

export interface PageOptions<S = any> {
  /** Window title (defaults to the script's name). */
  title?: string;
  width?: number;
  height?: number;
  /** Starts pinned on top of other windows (the window's pin button changes it). */
  onTop?: boolean;
  render: PageRender<S>;
}

/** Passed to run() and to actions. */
export interface RunContext {
  page: {
    /** Sends state to the script's page (if it's open), which re-renders with it. */
    update(state: unknown): void;
  };
}

export interface ScriptDefinition<P extends Params | ZodObjectLike = Params> {
  name: string;
  description?: string;
  /** The tile icon in the app, e.g. "download". See ICONS. */
  icon?: IconName;
  /**
   * The form: fields from this SDK's builder (\`text()\`, \`number()\`, …), or a Zod object
   * schema. With Zod, \`.meta({ title: "Label" })\` names a field, \`.describe()\` adds a hint,
   * and \`.meta({ kind: "folder" | "file" | "secret" })\` picks the input.
   */
  params?: P;
  schedule?: Schedule;
  /**
   * A page for this script, shown in its own window: React (with Tailwind and shadcn).
   * Window options with \`render\`, or just the render function.
   */
  page?: PageOptions | PageRender;
  /** Things the page can ask the script to do (\`call("pause")\`). */
  actions?: Record<string, (data: any, ctx: RunContext) => unknown | Promise<unknown>>;
  run: (params: P extends ZodObjectLike<infer T> ? T : P extends Params ? ParamValues<P> : never, ctx: RunContext) => unknown | Promise<unknown>;
}

export const DEFINITION = Symbol.for("yenae-script.definition");

export interface DefinedScript {
  [DEFINITION]: true;
  meta: ScriptMeta;
  run: (params: Record<string, unknown>, ctx?: RunContext) => unknown | Promise<unknown>;
  /** The page's render function (the app builds it for its window). */
  render?: PageRender;
  actions?: ScriptDefinition["actions"];
}

export function defineScript<P extends Params | ZodObjectLike = {}>(def: ScriptDefinition<P>): DefinedScript {
  const caller = callerFile();
  // In a page's browser bundle only the page matters: the form (and Zod) isn't read there.
  const inBrowser = typeof (globalThis as any).Bun === "undefined";
  const zod = isZod(def.params) ? def.params : null;
  const z = zod && !inBrowser ? zodModule(caller) : null;
  const params: Record<string, ParamSpec> = z ? zodToSpecs(z, zod!) : {};
  if (!zod) for (const [key, p] of Object.entries((def.params ?? {}) as Params)) params[key] = p.spec;
  const run = def.run as DefinedScript["run"];
  const page = typeof def.page === "function" ? { render: def.page } : def.page;
  const script: DefinedScript = {
    [DEFINITION]: true,
    meta: {
      name: def.name,
      description: def.description,
      icon: def.icon,
      params,
      schedule: def.schedule,
      file: caller?.replace(/^file:\/\//, ""),
      page: page ? { title: page.title, width: page.width, height: page.height, onTop: page.onTop } : undefined,
    },
    render: page?.render,
    actions: def.actions,
    // With Zod, values are checked (and converted) by the schema before the script sees them.
    run: zod
      ? (values, ctx) => {
          const r = zod.safeParse(values);
          if (!r.success) throw new InputError(zodIssues(r.error, params));
          return run(r.data as Record<string, unknown>, ctx);
        }
      : run,
  };
  // Run directly with `bun file.ts`: no app host, so run with CLI args.
  // (Not under `bun test`, which makes the test file the main module.)
  if (!inBrowser && !host() && process.env.NODE_ENV !== "test" && isMainModule(caller)) {
    queueMicrotask(() => runStandalone(script));
  }
  return script;
}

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
}

export type AskRequest =
  | { kind: "text"; message: string; default?: string; secret?: boolean; multiline?: boolean }
  | { kind: "select"; message: string; options: { value: string; label: string }[] }
  | { kind: "confirm"; message: string; default?: boolean }
  | { kind: "file" | "folder"; message: string };

export type ShowItem =
  | { kind: "text"; text: string }
  | { kind: "markdown"; markdown: string }
  | { kind: "table"; rows: Record<string, unknown>[] };

export const HOST = Symbol.for("yenae-script.host");

function host(): Host | undefined {
  return (globalThis as any)[HOST];
}

/** The file that called defineScript, from the stack trace. */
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

/** True when the script calling defineScript was started directly (`bun my-script.ts`). */
function isMainModule(caller: string | undefined): boolean {
  const main = (globalThis as any).Bun?.main ?? process.argv[1];
  if (!caller || typeof main !== "string") return false;
  const norm = (s: string) => s.replace(/\\/g, "/").toLowerCase();
  return norm(main) === norm(caller);
}

// ---------------------------------------------------------------- ask / show

export const ask = {
  text(message: string, opts: { default?: string; secret?: boolean; multiline?: boolean } = {}) {
    return request<string>({ kind: "text", message, ...opts });
  },
  select<const V extends string>(message: string, options: readonly (V | { value: V; label: string })[]) {
    return request<V>({
      kind: "select",
      message,
      options: options.map((o) => (typeof o === "string" ? { value: o, label: o } : o)),
    });
  },
  confirm(message: string, opts: { default?: boolean } = {}) {
    return request<boolean>({ kind: "confirm", message, ...opts });
  },
  file(message = "Choose a file") {
    return request<string>({ kind: "file", message });
  },
  folder(message = "Choose a folder") {
    return request<string>({ kind: "folder", message });
  },
};

export const show = {
  text(text: string) {
    emit({ kind: "text", text });
  },
  markdown(markdown: string) {
    emit({ kind: "markdown", markdown });
  },
  table(rows: Record<string, unknown>[]) {
    emit({ kind: "table", rows });
  },
};

async function request<T>(req: AskRequest): Promise<T> {
  const h = host();
  if (h) return (await h.ask(req)) as T;
  return terminalAsk(req) as T;
}

function emit(item: ShowItem) {
  const h = host();
  if (h) return h.show(item);
  if (item.kind === "text") console.log(item.text);
  else if (item.kind === "markdown") console.log(item.markdown);
  else console.table(item.rows);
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
    case "text":
      return p(req.message, req.default) ?? "";
    default:
      return p(`${req.message} (path)`) ?? "";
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
  const values = coerceParams(script.meta.params, args);
  try {
    const result = await script.run(values, { page: { update() {} } });
    if (result !== undefined) console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  }
}

/** Fill defaults and convert strings to the param's type. Throws on a missing required value. */
export function coerceParams(
  specs: Record<string, ParamSpec>,
  input: Record<string, unknown>,
): Record<string, unknown> {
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
