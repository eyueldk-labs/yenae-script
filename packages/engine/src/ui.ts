/**
 * Scripts' windows, tray icons, hotkeys, notifications and the clipboard.
 *
 * A script asks for them through the SDK (script process -> engine over Bun IPC); the engine
 * builds what a window shows and passes the request to the app's shell, which owns the real
 * windows and icons. The shell is the process that started the engine: it reads lines
 * `YENAE_UI {json}` from the engine's stdout and writes JSON lines to its stdin. No ports.
 *
 * Every item is named by a label the shell uses: `s-<run>-<id>`. When a run ends, the shell
 * removes everything it opened.
 *
 * A window can show in browsers on the person's other devices at the same time (gate.ts):
 * each is a viewer here, and gets and sends the same messages as the shell's own window.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunWindow } from "./runs";
import type { ToRunner } from "./protocol";
import { ICONS, type UiCommand, type UiEvent, type WindowSpec } from "@yenae/script";
import { buildView, UPDATE_EVENT, UPDATE_FAILED_EVENT, type BuiltView } from "./views";

/** Where a window was when an update closed it, in logical pixels (as the shell reported it). */
export interface WindowPlace {
  x: number;
  y: number;
  width: number;
  height: number;
  minimized: boolean;
  maximized: boolean;
}

/** What the shell needs to keep a window where the person put it: in the windows panel, on top, on the taskbar. */
export interface WidgetInfo {
  /** The same for every run of the script, so its place is remembered: "<script id>|<window id>" (the id the script gave it, if any). */
  key: string;
  /** The script's name. */
  name: string;
  /** Started by a schedule or with the app: don't bring it forward if it lives in the panel. */
  quiet: boolean;
}

/** To what a window shows. */
type ToView = { kind: "state"; state: unknown } | { kind: "emit"; name: string; data: unknown } | { kind: "reply"; call: number; value?: unknown; error?: string };
/** From what a window shows. */
type FromView = { kind: "hello" } | { kind: "call"; id: number; name: string; data: unknown } | { kind: "emit"; name: string; data: unknown };

/**
 * Engine -> shell. `restore` marks something an update may have closed: the shell leaves it
 * alone if it is still there, and otherwise opens it without taking the focus.
 */
export type ToShell =
  | { op: "window.open"; req: number; restore?: true; place?: WindowPlace; label: string; run: string; widget: WidgetInfo; dir?: string; entry?: string; files?: Record<string, string>; runtime?: string; url?: string; options: Omit<WindowSpec, "view" | "html" | "url" | "state" | "theme">; init: { state: unknown; theme: boolean; transparent: boolean; html: boolean } }
  | { op: "window.set"; label: string; options: Partial<WindowSpec> }
  | { op: "window.send"; label: string; msg: ToView }
  | { op: "window.focus"; label: string }
  | { op: "window.close"; label: string }
  | { op: "tray.open"; req: number; restore?: true; label: string; run: string; icon: string; tooltip?: string; menu?: unknown[] }
  | { op: "tray.set"; label: string; icon?: string; tooltip?: string; menu?: unknown[] }
  | { op: "tray.close"; label: string }
  | { op: "hotkey.open"; req: number; restore?: true; label: string; run: string; keys: string }
  | { op: "hotkey.close"; label: string }
  | { op: "notify"; title: string; body?: string }
  | { op: "clipboard"; req: number; text?: string }
  | { op: "cleanup"; run: string };

/** Shell -> engine. */
export type FromShell =
  | { t: "reply"; req: number; error?: string; value?: unknown }
  | { t: "closed"; label: string }
  | { t: "hidden"; label: string }
  /** The person brought a hidden window back from the windows panel. */
  | { t: "shown"; label: string }
  | { t: "view"; label: string; msg: FromView }
  | { t: "tray"; label: string; kind: "click" } | { t: "tray"; label: string; kind: "menu"; item: number }
  | { t: "hotkey"; label: string };

type Opening = Extract<ToShell, { op: `${string}.open` }>;

interface Item {
  run: string;
  id: string;
  kind: "window" | "tray" | "hotkey";
  state?: unknown;
  /** How the run's output names it: "the window “Timer”", "the hotkey Ctrl+Alt+P". */
  name?: string;
  /** A window's title. */
  title?: string;
  /** The window isn't showing, but its script still has it. */
  hidden?: boolean;
  /** Its run was started on another device, so it isn't on this computer's screen until someone asks for it there. */
  away?: boolean;
  /** How to open it again as it is now, for after an update. Set once it is open. */
  opening?: Opening;
  /** A window its script gave an id: "<script id>|<id>". The next run that opens it takes it over. */
  shared?: string;
  /** What can't change while the window is open; when it differs, a window taken over is opened anew. */
  look?: string;
  /** What its files are built from, to build them again when that changes. */
  source?: { file: string; exportName?: string; pkgDir: string };
  /** The build it shows. */
  version?: BuiltView["version"];
  /** Why the latest change to its files doesn't show. */
  problem?: string;
  /** Left open by the run before a restart, for this one to take over. */
  held?: true;
  /** The view's calls the script hasn't answered yet. */
  calls?: number[];
}

export type WindowOpening = Extract<ToShell, { op: "window.open" }>;

/** What a window is when its script doesn't say, for options that can change while it is open. */
const WINDOW_DEFAULTS = { onTop: false, resizable: true, skipTaskbar: false, visible: true };

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** How long a restarted script gets to take over its windows before they close. */
const HELD_MS = 10_000;

/** How long a run that lost its window to a newer one gets to give up its hotkeys. */
const LEAVE_MS = 2000;

/** A browser on another device that shows a window. */
interface Viewer {
  label: string;
  send(msg: ToView | { kind: "closed" }): void;
}

/** What a browser on another device can say about the window it shows. `close` is the person closing it. */
export type FromViewer = FromView | { kind: "close" };

/** What the next engine needs to carry on with runs' windows, tray icons and hotkeys. */
export interface UiNotes {
  items: [label: string, item: Item][];
  /** Requests the script still waits on; they are made again. */
  unanswered: { run: string; id: number; cmd: UiCommand }[];
  /** Runs started on another device that someone at this computer has used since. */
  backHere?: string[];
}

export interface UiDeps {
  /** Sends a message to a run's script process. */
  send(run: string, msg: ToRunner): void;
  /** The running script's package folder and tile icon. */
  script(run: string): { pkgDir: string; name: string; icon?: string; id: string; quiet: boolean; away?: boolean } | undefined;
  /** The runtime folder (React and the view helpers). */
  runtime(): Promise<string>;
  /** A line in the run's output, so its history shows what it opened and when it closed. */
  note?(run: string, text: string): void;
  /** A run's windows changed (the app lists them). */
  windowsChanged?(run: string, windows: RunWindow[]): void;
}

export const NO_SHELL = "Windows, tray icons, hotkeys and the clipboard need the Yenae Script app (this engine runs without it).";

/** The tray icons for ICONS: bundled next to the engine, or the source assets in development. */
function iconDir() {
  for (const d of [join(import.meta.dir, "icons"), join(import.meta.dir, "..", "assets", "icons")]) if (existsSync(d)) return d;
  return join(import.meta.dir, "icons");
}

export class Ui {
  private shell?: (msg: ToShell) => void;
  private items = new Map<string, Item>();
  private replies = new Map<number, { resolve: (value: unknown) => void; reject: (e: Error) => void }>();
  /** Not from 1: the shell can still answer the engine before this one. */
  private nextReq = Date.now();
  /** Shared windows being opened: one run at a time. */
  private turns = new Map<string, Promise<unknown>>();
  /** Scripts whose earlier run just lost a window to a newer one -> until when it may still have its hotkeys. */
  private leaving = new Map<string, number>();
  private unanswered = new Set<UiNotes["unanswered"][number]>();
  private viewers = new Set<Viewer>();
  /** Viewers' calls the script hasn't answered. Their numbers are below 0, where the shell's never are. */
  private viewerCalls = new Map<number, { viewer: Viewer; call: number }>();
  private nextCall = -Date.now();
  /** Runs started on another device that someone at this computer has used since. */
  private backHere = new Set<string>();

  constructor(private deps: UiDeps) {}

  /** Connects the shell (the app). Without one, windows and tray icons can't open. */
  attach(send: (msg: ToShell) => void) {
    this.shell = send;
  }

  get attached() {
    return !!this.shell;
  }

  static label(run: string, id: string) {
    return `s-${run.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}-${id.replace(/[^a-zA-Z0-9]/g, "")}`;
  }

  /** A script's request, answered over its channel. */
  async fromScript(run: string, id: number, cmd: UiCommand, doing: Promise<unknown> = this.command(run, cmd)) {
    const request = { run, id, cmd };
    this.unanswered.add(request);
    const answer = await doing.then(
      (value) => ({ value: value ?? null }),
      (e) => ({ error: e?.message ?? String(e) }),
    );
    this.unanswered.delete(request);
    this.deps.send(run, { t: "uiDone", id, ...answer });
  }

  /** Waits a moment for scripts' requests to be answered. */
  async idle(ms = 3000) {
    for (const end = Date.now() + ms; this.unanswered.size && Date.now() < end; ) await Bun.sleep(20);
  }

  /** What the next engine needs for these runs (see adopt). */
  notes(runs: ReadonlySet<string>): UiNotes {
    return {
      items: [...this.items].filter(([, i]) => i.opening && runs.has(i.run)),
      unanswered: [...this.unanswered].filter((u) => runs.has(u.run)),
      backHere: [...this.backHere].filter((run) => runs.has(run)),
    };
  }

  /** Where the shell says windows are, so they come back there. */
  setPlaces(places: Record<string, WindowPlace>) {
    for (const [label, place] of Object.entries(places)) {
      const opening = this.items.get(label)?.opening;
      if (opening?.op === "window.open") opening.place = place;
    }
  }

  /** Carries on with what scripts have open, opening again what the update closed. */
  adopt(notes: UiNotes) {
    for (const run of notes.backHere ?? []) this.backHere.add(run);
    const unanswered = new Set(notes.unanswered);
    for (const [label, item] of notes.items) {
      this.items.set(label, item);
      if (item.held) this.closeUnclaimed(label, item);
      const reopened = this.reopen(label, item);
      // The script still waits to hear that this opened: the shell may have done it by now, or not.
      const asked = notes.unanswered.find(({ run, cmd }) => cmd.op.endsWith(".open") && "id" in cmd && run === item.run && cmd.id === item.id);
      if (asked) {
        unanswered.delete(asked);
        this.fromScript(asked.run, asked.id, asked.cmd, reopened.then(() => null));
      } else reopened.catch((e) => this.lost(item, e));
    }
    for (const { run, id, cmd } of unanswered) this.fromScript(run, id, cmd);
  }

  private async reopen(label: string, item: Item) {
    const opening = { ...item.opening!, restore: true as const };
    try {
      if (opening.op === "window.open") {
        opening.options = { ...opening.options, visible: !item.hidden && !item.away };
        opening.init = { ...opening.init, state: item.state ?? null };
        // The update brought its own.
        if (opening.runtime) opening.runtime = await this.deps.runtime();
      }
      await this.request(opening);
    } catch (e) {
      // Closed by its script meanwhile: nothing is missing.
      if (this.items.get(label) !== item) return;
      this.drop(label);
      throw e;
    }
  }

  /** What a script had open couldn't be opened again. */
  private lost(item: Item, e: unknown) {
    this.deps.note?.(item.run, `Couldn't bring back ${item.name} after the update: ${e instanceof Error ? e.message : e}`);
    if (item.kind === "window") {
      this.changed(item.run);
      this.toRun(item.run, { id: item.id, kind: "closed" });
    }
  }

  private toRun(run: string, event: UiEvent) {
    this.deps.send(run, { t: "uiEvent", event });
  }

  /** A script's request. Resolves with its result; throws a plain error the script sees. */
  async command(run: string, cmd: UiCommand): Promise<unknown> {
    const send = this.shell;
    if (cmd.op === "notify") {
      if (send) send({ op: "notify", title: String(cmd.title), body: cmd.body === undefined ? undefined : String(cmd.body) });
      this.deps.note?.(run, `Notified: ${cmd.title}${cmd.body ? ` · ${cmd.body}` : ""}`);
      return null;
    }
    if (!send) throw new Error(NO_SHELL);
    if (cmd.op === "clipboard") {
      if (cmd.text === undefined) {
        const text = await this.request({ op: "clipboard", req: 0 });
        this.deps.note?.(run, "Read the clipboard.");
        return typeof text === "string" ? text : "";
      }
      const text = String(cmd.text);
      await this.request({ op: "clipboard", req: 0, text });
      // The text may be private (a password), so the history only says how much.
      this.deps.note?.(run, `Copied ${text.length === 1 ? "1 character" : `${text.length} characters`} to the clipboard.`);
      return null;
    }
    // A window taken over from an earlier run keeps that run's label.
    const [label, item] = [...this.items].find(([, i]) => i.run === run && i.id === cmd.id && !i.held) ?? [Ui.label(run, cmd.id)];
    switch (cmd.op) {
      case "window.open": {
        const { shared } = cmd.options;
        const script = this.deps.script(run)?.id;
        if (!shared || !script) return this.openWindow(run, cmd);
        // Encoded: the shell reads the script from before the last "|".
        const key = `${script}|${encodeURIComponent(shared)}`;
        return this.inTurn(key, () => this.openWindow(run, cmd, key));
      }
      case "window.set": {
        if (!item) return null;
        const { state, ...options } = cmd.options;
        const visible = options.visible;
        // Its script may show it again, but that isn't someone asking for it at this computer.
        if (item.away && visible) delete options.visible;
        if (Object.keys(options).length) send({ op: "window.set", label, options });
        if (item.opening?.op === "window.open") Object.assign(item.opening.options, options);
        if (visible !== undefined) this.setHidden(item, !visible);
        if (options.title !== undefined && options.title !== item.title) {
          item.title = options.title;
          this.changed(run);
        }
        if (state !== undefined) {
          item.state = state;
          this.toViews(label, { kind: "state", state });
        }
        return null;
      }
      case "window.emit":
        if (item) this.toViews(label, { kind: "emit", name: cmd.name, data: cmd.data ?? null });
        return null;
      case "window.reply":
        if (item) {
          item.calls = item.calls?.filter((c) => c !== cmd.call);
          this.answerCall(label, cmd.call, { value: cmd.value ?? null, error: cmd.error });
        }
        return null;
      case "window.focus":
        if (item) {
          if (!item.away) send({ op: "window.focus", label });
          this.setHidden(item, false);
        }
        return null;
      case "window.close":
        if (item) {
          this.drop(label);
          this.deps.note?.(run, `Closed ${item.name}.`);
          send({ op: "window.close", label });
          this.changed(run);
        }
        return null;
      case "tray.open": {
        const s = this.deps.script(run);
        if (!s) throw new Error("This run has ended.");
        const icon = this.icon(cmd.options.icon ?? { name: s.icon && (ICONS as readonly string[]).includes(s.icon) ? s.icon : "zap" });
        this.items.set(label, { run, id: cmd.id, kind: "tray", name: "its tray icon" });
        try {
          await this.open(label, { op: "tray.open", req: 0, label, run, icon, tooltip: cmd.options.tooltip ?? s.name, menu: cmd.options.menu });
        } catch (e) {
          this.items.delete(label);
          throw e;
        }
        this.deps.note?.(run, "Added its tray icon.");
        return null;
      }
      case "tray.set": {
        if (!item) return null;
        const { tooltip, menu } = cmd.options;
        const icon = cmd.options.icon && this.icon(cmd.options.icon);
        send({ op: "tray.set", label, icon, tooltip, menu });
        if (item.opening?.op === "tray.open") Object.assign(item.opening, icon && { icon }, tooltip !== undefined && { tooltip }, menu && { menu });
        return null;
      }
      case "tray.close":
        if (item) {
          this.items.delete(label);
          this.deps.note?.(run, "Removed its tray icon.");
          send({ op: "tray.close", label });
        }
        return null;
      case "hotkey.open": {
        this.items.set(label, { run, id: cmd.id, kind: "hotkey", name: `the hotkey ${cmd.keys}` });
        try {
          await this.openHotkey(label, { op: "hotkey.open", req: 0, label, run, keys: String(cmd.keys) });
        } catch (e) {
          this.items.delete(label);
          throw e;
        }
        this.deps.note?.(run, `Listening for ${cmd.keys}.`);
        return null;
      }
      case "hotkey.close":
        if (item) {
          this.items.delete(label);
          this.deps.note?.(run, `Stopped listening for ${item.name?.replace("the hotkey ", "")}.`);
          send({ op: "hotkey.close", label });
        }
        return null;
    }
    throw new Error(`Unknown request "${(cmd as any).op}".`);
  }

  private async inTurn<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const turn = (this.turns.get(key) ?? Promise.resolve()).then(fn);
    const over = turn.catch(() => {});
    this.turns.set(key, over);
    try {
      return await turn;
    } finally {
      if (this.turns.get(key) === over) this.turns.delete(key);
    }
  }

  private async openWindow(run: string, cmd: Extract<UiCommand, { op: "window.open" }>, shared?: string) {
    const s = this.deps.script(run);
    if (!s) throw new Error("This run has ended.");
    const { view, viewExport, html, url, state, theme, shared: _, ...options } = cmd.options;
    const label = Ui.label(run, cmd.id);
    const init = { state: state ?? null, theme: theme !== false, transparent: !!options.transparent, html: !!html };
    const widget = { key: shared ?? `${s.id}|${cmd.id}`, name: s.name, quiet: s.quiet };
    // The shell ends what a run opened along with it, but a window can go on with the next run.
    const base = { label, run: label, widget, options: { title: s.name, size: [380, 480] as [number, number], ...options }, init };
    const name = `the window “${base.options.title}”`;
    const item: Item = { run, id: cmd.id, kind: "window", state: init.state, name, title: base.options.title, hidden: options.visible === false, away: this.isAway(run), shared };
    this.items.set(label, item);
    try {
      let opening: WindowOpening;
      if (url) {
        if (!/^https?:\/\//i.test(url)) throw new Error(`A window's url must start with http:// or https:// (got "${url}").`);
        opening = { op: "window.open", req: 0, ...base, url };
      } else {
        const runtime = await this.deps.runtime();
        item.source = { file: view ?? html!, exportName: viewExport, pkgDir: s.pkgDir };
        const built = await buildView(item.source.file, s.pkgDir, runtime, viewExport);
        item.version = built.version;
        opening = { op: "window.open", req: 0, ...base, dir: built.dir, entry: built.entry, files: built.files, runtime };
      }
      // It ended while its view was built.
      if (this.items.get(label) !== item) throw new Error("This run has ended.");
      item.look = JSON.stringify([url, opening.dir, opening.entry, init.theme, init.transparent, options.frame !== false, !!options.runInBackground]);
      const others = [...this.items].filter(([l]) => l !== label);
      const earlier =
        others.find(([, i]) => i.held && i.run === run && (i.opening as WindowOpening).widget.key === widget.key) ?? (shared ? others.find(([, i]) => i.shared === shared) : undefined);
      if (earlier) {
        const [itsLabel, its] = earlier;
        if (!its.held) {
          this.leaving.set(s.id, Date.now() + LEAVE_MS);
          this.leave(its);
        }
        this.items.delete(itsLabel);
        this.changed(its.run);
        if (its.look === item.look) {
          this.items.delete(label);
          this.takeOver(itsLabel, its, item, opening);
          return null;
        }
        // It shows something else now, which an open window can't change to.
        this.viewersClosed(itsLabel);
        if (!its.away && !its.hidden) item.away = false;
        this.shell!({ op: "window.close", label: itsLabel });
      }
      await this.open(label, opening);
    } catch (e) {
      if (this.items.get(label) === item) this.items.delete(label);
      throw e;
    }
    this.deps.note?.(run, `Opened ${name}.`);
    this.changed(run);
    return null;
  }

  /** A newer run takes this window: for the run that had it, it is closed. */
  private leave(item: Item) {
    this.deps.note?.(item.run, `A newer run took over ${item.name}.`);
    this.toRun(item.run, { id: item.id, kind: "closed" });
  }

  /** The open window goes on as `next`'s: only what its script asks for differently changes. */
  private takeOver(label: string, had: Item, next: Item, opening: WindowOpening) {
    const send = this.shell!;
    const before: Record<string, unknown> = { ...WINDOW_DEFAULTS, ...(had.opening as WindowOpening).options };
    // Where the person moved or sized it stays, unless the script itself now says otherwise.
    const options = Object.fromEntries(Object.entries({ ...WINDOW_DEFAULTS, ...opening.options }).filter(([k, v]) => !Bun.deepEquals(v, before[k])));
    const wanted = opening.options.visible !== false;
    const away = this.isAway(next.run);
    // Started by itself, it doesn't come forward, nor back if the person closed it to the background.
    const { quiet } = opening.widget;
    const forward = wanted && !quiet && !away;
    const hidden = forward || (away && wanted) ? false : options.visible === undefined ? !!had.hidden : !wanted;
    if (away && wanted) delete options.visible;
    this.items.set(label, { ...next, hidden, away: away ? !!(had.away || had.hidden) : quiet && !!had.away, opening: { ...opening, label, run: label } });
    for (const call of had.calls ?? []) this.answerCall(label, call, { error: "The script was started again." });
    if (Object.keys(options).length) send({ op: "window.set", label, options });
    this.toViews(label, { kind: "state", state: next.state });
    this.sendUpdate(label, had.version, next.version);
    if (forward) send({ op: "window.focus", label });
    if (hidden && wanted) this.toRun(next.run, { id: next.id, kind: "hidden" });
    this.deps.note?.(next.run, `Updated ${next.name}, open since an earlier run.`);
    this.changed(next.run);
  }

  private refreshing = Promise.resolve();

  /** Files changed: open windows show what theirs are built from now, while their scripts run on. */
  refresh() {
    return (this.refreshing = this.refreshing.then(async () => {
      await Promise.all([...this.items].map(([label, item]) => this.refreshWindow(label, item)));
    }));
  }

  private async refreshWindow(label: string, item: Item) {
    const { source } = item;
    if (!source || !item.opening) return;
    try {
      const { version } = await buildView(source.file, source.pkgDir, await this.deps.runtime(), source.exportName);
      item.problem = undefined;
      if (this.items.get(label) !== item) return;
      this.sendUpdate(label, item.version, version);
      item.version = version;
    } catch (e) {
      this.updateFailed(item, e instanceof Error ? e.message : String(e));
    }
  }

  private sendUpdate(label: string, had: Item["version"], now: Item["version"]) {
    if (!Bun.deepEquals(had, now)) this.toViews(label, { kind: "emit", name: UPDATE_EVENT, data: { code: had?.code !== now?.code } });
  }

  /** The window goes on with what it showed; the run's output says why, once. */
  private updateFailed(item: Item, problem: string) {
    if (item.problem === problem) return;
    item.problem = problem;
    this.deps.note?.(item.run, `${capital(item.name ?? "a window")} keeps its last version, because the new one has a mistake: ${problem}`);
  }

  /** Opens a hotkey, waiting a moment for it if the run this one just took a window from may still have it. */
  private async openHotkey(label: string, opening: Extract<ToShell, { op: "hotkey.open" }>) {
    const until = this.leaving.get(this.deps.script(opening.run)?.id ?? "") ?? 0;
    for (; ; await Bun.sleep(50)) {
      try {
        return await this.open(label, opening);
      } catch (e) {
        if (Date.now() > until || !this.items.has(label)) throw e;
      }
    }
  }

  /** A message from the shell. */
  fromShell(msg: FromShell) {
    if (msg.t === "reply") {
      const r = this.replies.get(msg.req);
      this.replies.delete(msg.req);
      if (msg.error) r?.reject(new Error(msg.error));
      else r?.resolve(msg.value);
      return;
    }
    const item = this.items.get(msg.label);
    if (!item) return;
    const to = (e: UiEvent) => item.held || this.toRun(item.run, e);
    if (msg.t === "closed") {
      this.drop(msg.label);
      this.changed(item.run);
      this.deps.note?.(item.run, `${capital(item.name ?? "a window")} was closed.`);
      to({ id: item.id, kind: "closed" });
    } else if (msg.t === "hidden") {
      this.deps.note?.(item.run, `${capital(item.name ?? "a window")} was closed. The script keeps running in the background.`);
      this.setHidden(item, true);
      to({ id: item.id, kind: "hidden" });
    } else if (msg.t === "shown") {
      this.isHere(item);
    } else if (msg.t === "view") {
      const m = msg.msg;
      if (m.kind === "hello") this.shell?.({ op: "window.send", label: msg.label, msg: { kind: "state", state: item.state ?? null } });
      else this.fromView(item, m);
    } else if (msg.t === "tray") {
      this.backHere.add(item.run);
      to(msg.kind === "menu" ? { id: item.id, kind: "menu", item: Number(msg.item) } : { id: item.id, kind: "click" });
    } else if (msg.t === "hotkey") {
      this.backHere.add(item.run);
      to({ id: item.id, kind: "press" });
    }
  }

  /** A window's view called its script or sent it an event. */
  private fromView(item: Item, m: Exclude<FromView, { kind: "hello" }>) {
    if (m.kind === "emit" && m.name === UPDATE_FAILED_EVENT) return this.updateFailed(item, String(m.data));
    if (m.kind === "call") (item.calls ??= []).push(Number(m.id));
    // Its next run isn't there yet: it answers what was asked meanwhile once it takes over.
    if (item.held) return;
    if (m.kind === "call") {
      this.toRun(item.run, { id: item.id, kind: "call", call: Number(m.id), name: String(m.name), data: m.data ?? null });
    } else this.toRun(item.run, { id: item.id, kind: "emit", name: String(m.name), data: m.data ?? null });
  }

  /** To every place a window shows. */
  private toViews(label: string, msg: Exclude<ToView, { kind: "reply" }>) {
    this.shell?.({ op: "window.send", label, msg });
    for (const v of this.viewers) if (v.label === label) v.send(msg);
  }

  /** The script's answer goes only to the view that asked. */
  private answerCall(label: string, call: number, answer: { value?: unknown; error?: string }) {
    if (call >= 0) return this.shell?.({ op: "window.send", label, msg: { kind: "reply", call, ...answer } });
    const asked = this.viewerCalls.get(call);
    this.viewerCalls.delete(call);
    if (asked) asked.viewer.send({ kind: "reply", call: asked.call, ...answer });
  }

  /** How an open window looks and what it shows, for a browser on another device. */
  opened(label: string): WindowOpening | undefined {
    const item = this.items.get(label);
    return item?.opening?.op === "window.open" ? { ...item.opening, init: { ...item.opening.init, state: item.state ?? null } } : undefined;
  }

  /** The files every view shares. */
  runtime() {
    return this.deps.runtime();
  }

  /** Shows a window in a browser on another device too, until `stop`. */
  watch(label: string, send: Viewer["send"]) {
    const viewer: Viewer = { label, send };
    this.viewers.add(viewer);
    return {
      say: (msg: FromViewer) => {
        const item = this.items.get(label);
        if (item?.opening?.op !== "window.open") return send({ kind: "closed" });
        if (msg.kind === "hello") send({ kind: "state", state: item.state ?? null });
        else if (msg.kind === "close") this.closeFor(label, item.opening);
        else if (msg.kind === "call") {
          const id = this.nextCall--;
          this.viewerCalls.set(id, { viewer, call: Number(msg.id) });
          this.fromView(item, { ...msg, id });
        } else if (msg.kind === "emit") this.fromView(item, msg);
      },
      stop: () => {
        this.viewers.delete(viewer);
        for (const [id, c] of this.viewerCalls) if (c.viewer === viewer) this.viewerCalls.delete(id);
      },
    };
  }

  /** The person closed a window on another device: the same as closing it here. */
  private closeFor(label: string, opening: WindowOpening) {
    const background = !!opening.options.runInBackground;
    this.shell?.(background ? { op: "window.set", label, options: { visible: false } } : { op: "window.close", label });
    this.fromShell({ t: background ? "hidden" : "closed", label });
  }

  /** An item is gone, wherever it showed. */
  private drop(label: string) {
    this.items.delete(label);
    this.viewersClosed(label);
  }

  private viewersClosed(label: string) {
    for (const v of this.viewers) if (v.label === label) v.send({ kind: "closed" });
  }

  /** Started on another device, and nobody at this computer has used it since. */
  private isAway(run: string) {
    return !!this.deps.script(run)?.away && !this.backHere.has(run);
  }

  /** The window is on this computer's screen now. */
  private isHere(item: Item) {
    this.backHere.add(item.run);
    if (!item.away && !item.hidden) return;
    item.away = item.hidden = false;
    this.changed(item.run);
  }

  /** A run ended: the shell removes all it opened. */
  cleanup(run: string) {
    this.backHere.delete(run);
    let had = false;
    for (const [label, item] of this.items) {
      if (item.run !== run || item.held) continue;
      this.drop(label);
      if (item.kind === "window") this.shell?.({ op: "window.close", label });
      else had = true;
    }
    if (had) this.shell?.({ op: "cleanup", run });
  }

  /** A run is being restarted: takes its windows out of its hands, so they stay open when it ends. */
  hold(run: string) {
    // One opened by an older version of the app closes with its run.
    const held = [...this.items].filter(([label, i]) => i.run === run && i.opening?.op === "window.open" && i.opening.run === label);
    for (const [, item] of held) item.held = true;
    /** Leaves them for the run that comes next, for a while. */
    return (next: string) => {
      for (const [label, item] of held) {
        if (this.items.get(label) !== item) continue;
        item.run = next;
        this.closeUnclaimed(label, item);
      }
      this.changed(next);
    };
  }

  private closeUnclaimed(label: string, item: Item) {
    setTimeout(() => {
      if (this.items.get(label) !== item) return;
      this.drop(label);
      this.shell?.({ op: "window.close", label });
      this.changed(item.run);
    }, HELD_MS).unref();
  }

  /** The run has something open: a window, a tray icon or a hotkey. */
  hasOpen(run: string) {
    return [...this.items.values()].some((i) => i.run === run);
  }

  /** The script is still answering something its window asked for. */
  isAnswering(run: string) {
    return [...this.items.values()].some((i) => i.run === run && i.calls?.length);
  }

  /** The run shows a window that its script's next run takes over. */
  sharesWindow(run: string) {
    return [...this.items.values()].some((i) => i.run === run && i.shared && i.opening);
  }

  /** A run's windows, as the app lists them. */
  windows(run: string): RunWindow[] {
    return [...this.items].filter(([, i]) => i.run === run && i.opening?.op === "window.open").map(([label, i]) => ({ label, title: i.title ?? "Window", ...(i.hidden && { hidden: true }), ...(i.away && { away: true }), ...(i.opening?.op === "window.open" && i.opening.url && { url: i.opening.url }) }));
  }

  /** The person picked a script's window in the app: bring it forward (shown if it was hidden). */
  show(label: string) {
    const item = this.items.get(label);
    if (!item || item.kind !== "window") throw new Error("That window is closed.");
    this.shell?.({ op: "window.focus", label });
    this.isHere(item);
  }

  /** Showing or hiding a window updates the app's list, only when it changed. */
  private setHidden(item: Item, hidden: boolean) {
    if (!!item.hidden === hidden) return;
    item.hidden = hidden;
    this.changed(item.run);
  }

  private changed(run: string) {
    this.deps.windowsChanged?.(run, this.windows(run));
  }

  /** What the shell shows of a run (for tests and the app's state). */
  labels(run?: string) {
    return [...this.items].filter(([, i]) => !run || i.run === run).map(([l]) => l);
  }

  /** Opens something and remembers how, for after an update. */
  private async open(label: string, opening: Opening) {
    const item = this.items.get(label);
    // Before the shell answers: the script may already change it.
    if (item) item.opening = opening;
    await this.request(opening.op === "window.open" && item?.away ? { ...opening, options: { ...opening.options, visible: false } } : opening);
  }

  private request(msg: Extract<ToShell, { req: number }>) {
    const req = this.nextReq++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.replies.delete(req);
        reject(new Error("The app didn't answer."));
      }, 20_000);
      this.replies.set(req, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.shell!({ ...msg, req });
    });
  }

  /** A tray icon as base64 PNG: one of ICONS, or a PNG file the script names. */
  private icon(icon: { name: string } | { path: string }): string {
    if ("name" in icon) {
      const file = join(iconDir(), `${icon.name}.png`);
      if (!existsSync(file)) throw new Error(`There's no icon called "${icon.name}".`);
      return readFileSync(file).toString("base64");
    }
    if (!/\.png$/i.test(icon.path)) throw new Error(`A tray icon file must be a PNG (got "${icon.path}").`);
    if (!existsSync(icon.path)) throw new Error(`The tray icon file isn't there: ${icon.path}`);
    return readFileSync(icon.path).toString("base64");
  }
}
