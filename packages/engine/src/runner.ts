/**
 * Runs inside the script's process: `bun runner.js <describe|run> <script>`.
 *
 * It installs a host for the SDK, imports the script and either reports its
 * metadata (describe) or calls its `run` (run). Messages to the engine go over
 * Bun's IPC channel, so the script's stdout and stderr stay plain output.
 *
 * The script's package has @yenae/script as a dependency; the SDK is found by symbols, so
 * any copy of it works.
 */
import { pathToFileURL } from "node:url";
import type { ToEngine, ToRunner } from "./protocol";
import { coerce } from "./coerce";

const DEFINITION = Symbol.for("yenae-script.definition");
const HOST = Symbol.for("yenae-script.host");

const [mode, scriptPath] = process.argv.slice(2);
/** Which export to run (a package's entry can export several scripts). */
const exportName = process.env.YENAE_EXPORT || "default";

const channel = (process as any).channel as { ref(): void; unref(): void } | undefined;

function send(msg: ToEngine) {
  process.send?.(msg);
}

// The IPC channel keeps the process alive. Hold it only while waiting on the app (an answer,
// a window or tray icon that is open), so plain scripts exit on their own like under `bun script.ts`.
channel?.unref();
let holds = 0;
function hold(delta: 1 | -1) {
  holds += delta;
  if (delta === 1 && holds === 1) channel?.ref();
  if (holds === 0) {
    channel?.unref();
    maybeDone();
  }
}

/** run() has returned; the run ends once nothing else holds it open. */
let ran = false;
let doneSent = false;
function maybeDone() {
  if (ran && holds === 0 && !doneSent) {
    doneSent = true;
    send({ t: "done" });
  }
}

const answers = new Map<number, (v: unknown) => void>();
const uiReplies = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let uiListener: ((e: any) => void) | undefined;
let nextId = 1;

process.on("message", (msg: ToRunner) => {
  if (msg.t === "answer") {
    const resolve = answers.get(msg.id);
    if (!resolve) return;
    answers.delete(msg.id);
    resolve(msg.value);
    hold(-1);
  } else if (msg.t === "uiDone") {
    const r = uiReplies.get(msg.id);
    if (!r) return;
    uiReplies.delete(msg.id);
    if (msg.error) r.reject(new Error(msg.error));
    else r.resolve(msg.value);
    hold(-1);
  } else if (msg.t === "uiEvent") {
    uiListener?.(msg.event);
  }
});

const duringDescribe = (what: string) => new Error(`${what} ran while the app was reading the script's form. Move it inside run().`);

(globalThis as any)[HOST] = {
  ask(request: any) {
    if (mode === "describe") return Promise.reject(duringDescribe("ask()"));
    const id = nextId++;
    hold(1);
    return new Promise((resolve) => {
      answers.set(id, resolve);
      send({ t: "ask", id, request });
    });
  },
  show(item: any) {
    send({ t: "show", item });
  },
  ui: {
    send(cmd: any) {
      if (mode === "describe") return Promise.reject(duringDescribe(cmd.op.split(".")[0] + "()"));
      const id = nextId++;
      hold(1);
      return new Promise((resolve, reject) => {
        uiReplies.set(id, { resolve, reject });
        send({ t: "ui", id, cmd });
      });
    },
    listen(fn: (e: any) => void) {
      uiListener = fn;
    },
    hold,
  },
};

type Definition = { meta: any; run: (p: Record<string, unknown>) => unknown };
const isDefinition = (v: any): v is Definition => !!v && typeof v === "object" && !!v[DEFINITION];

/** Every script the entry exports: the default export and each named one. */
function definitions(mod: Record<string, unknown>) {
  return Object.entries(mod).filter((e): e is [string, Definition] => isDefinition(e[1]));
}

function toShow(result: unknown) {
  if (result === undefined || result === null) return;
  if (typeof result === "string") return send({ t: "show", item: { kind: "text", text: result } });
  if (Array.isArray(result) && result.every((r) => r && typeof r === "object" && !Array.isArray(r)))
    return send({ t: "show", item: { kind: "table", rows: result as any } });
  send({ t: "show", item: { kind: "text", text: JSON.stringify(result, null, 2) } });
}

function fail(e: unknown) {
  const err = e instanceof Error ? e : new Error(String(e));
  console.error(err.stack ?? err.message);
  send({ t: "error", message: err.message });
  process.exitCode = 1;
}

/**
 * A script can import its window's component (`import Timer from "./timer"`, then
 * `window({ view: Timer })`). The component runs in the window, not here, so a .tsx/.jsx
 * file without defineScript loads in the script as references: each export becomes a
 * stand-in that names its file and export, which window() passes on to be built.
 */
function viewFiles() {
  Bun.plugin({
    name: "yenae-script views",
    setup(build) {
      build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => {
        const loader = args.path.endsWith(".jsx") ? "jsx" : "tsx";
        const src = await Bun.file(args.path).text();
        if (/\bdefineScript\s*\(/.test(src)) return { contents: src, loader };
        const { exports } = new Bun.Transpiler({ loader }).scan(src);
        const ref = (name: string) =>
          `Object.assign(function View() { throw new Error("A view runs in its window: window({ view })."); }, { [Symbol.for("yenae-script.view")]: ${JSON.stringify({ file: args.path, export: name })} })`;
        const contents = exports.map((n) => (n === "default" ? `export default ${ref(n)};` : `export const ${n} = ${ref(n)};`)).join("\n");
        return { contents, loader: "js" };
      });
    },
  });
}

async function main() {
  if (!scriptPath || (mode !== "describe" && mode !== "run")) {
    console.error("usage: runner <describe|run> <entry>");
    process.exit(2);
  }
  if (mode === "describe") process.env.YENAE_DESCRIBE = "1";

  viewFiles();
  const mod = await import(pathToFileURL(scriptPath).href);

  if (mode === "describe") {
    send({ t: "scripts", scripts: definitions(mod).map(([name, d]) => ({ export: name, meta: d.meta })) });
    // Don't wait for timers a script may have started at the top level.
    setTimeout(() => process.exit(0), 50);
    return;
  }

  const def = mod[exportName];
  if (!isDefinition(def)) throw new Error(`The package doesn't export a script called "${exportName}".`);

  const input = JSON.parse(process.env.YENAE_PARAMS || "{}");
  const values = coerce(def.meta.params ?? {}, input);
  const result = await def.run(values);
  toShow(result);
  ran = true;
  maybeDone();
}

// An error in a click or call handler is reported; the script keeps going.
process.on("unhandledRejection", fail);
// An error from run() itself ends the run, even with a window open.
main().catch((e) => {
  fail(e);
  setTimeout(() => process.exit(1), 100);
});
