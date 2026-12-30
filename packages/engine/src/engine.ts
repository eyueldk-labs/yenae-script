import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { uptime } from "node:os";
import { Store, type ScheduleRow } from "./db";
import { removeOldBuns } from "./hosts";
import { Remote } from "./remote";
import { Runs, type LiveRun } from "./runs";
import { Scheduler } from "./scheduler";
import { codeOf, findLegacy, scanWorkspace, type Project, type ScriptInfo } from "./scan";
import { Ui, type WindowPlace } from "./ui";
import { runtimeDir } from "./views";
import { ensureWorkspace, createPackage, seedExamples } from "./workspace";
import { openInEditor } from "./launch";
import { AGENTS, type AgentPick, agentCommand, agentModels, detectAgents } from "./agents";
import { aiClients, connectAiClient, ensureBridge, resyncAiClients } from "./ai-clients";
import { idOfPlace } from "./identity";
import { insideWorkspace, toPosix } from "./paths";
import { cleanName, renamePackageFile, renameScriptFile } from "./rename";
import { newRunId } from "./ids";
import { listPackageFiles, move, readPackageFile, removeIfEmpty, writePackageFile } from "./files";
import type { RunSource, RunSummary } from "./db";

export interface Settings {
  workspace: string;
  port: number;
  token: string;
}

/** The chat's runs are recorded under this id (it's no script). */
export const CHAT = "@chat";

/** The last thing an agent said in a run (its final message). */
function lastSaid(events: { t: string; item?: any }[]) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.t === "show" && e.item?.kind === "markdown") return String(e.item.markdown);
  }
  return "";
}

export interface Preset {
  name: string;
  values: Record<string, unknown>;
}

/** What a deleted script had, kept beside its files in the trash (meta.json). */
interface Deleted {
  script: string;
  project: string;
  /** Where the package was; missing in older ones, where it is the same as project. */
  folder?: string;
  /** One of several in its package: its file, and the line that exported it. */
  removed: { file: string; line: string } | null;
  schedule: ScheduleRow | null;
  startup?: Record<string, unknown> | null;
  alwaysOn?: Record<string, unknown> | null;
  presets?: Preset[];
}

/** How long a stopped script gets to end before its files are moved anyway. */
const STOP_TIMEOUT = 5000;

/** How long a script counts as just started: opening its window, or failing on new code. */
const STARTING_MS = 15_000;

/** How long a changed script gets to finish what its window asked for before it restarts. */
const ANSWERING_MS = 60_000;

/** How long the fix of a script that failed after a restart still starts it again. */
const RETRY_FOR_MS = 30 * 60_000;

export class Engine {
  store: Store;
  runs: Runs;
  /** Scripts' windows, tray icons and hotkeys (shown by the app's shell). */
  ui: Ui;
  scheduler: Scheduler;
  /** Opening the app from the person's other devices. */
  remote: Remote;
  settings: Settings;
  projects: Project[] = [];
  scripts: ScriptInfo[] = [];
  scanning: Promise<void> | null = null;
  private watcher: FSWatcher | null = null;
  private changeListeners = new Set<() => void>();

  constructor(
    private dataDir: string,
    overrides: Partial<Settings>,
    /** examples: false leaves a new scripts folder empty (tests). */
    private opts: { examples?: boolean } = {},
  ) {
    mkdirSync(dataDir, { recursive: true });
    // Packages scripts import are downloaded into the app's own folder, not a global one.
    process.env.BUN_INSTALL_CACHE_DIR = join(dataDir, "packages");
    this.settings = this.loadSettings(overrides);
    this.store = new Store(dataDir);
    this.runs = new Runs(this.store, dataDir);
    this.ui = new Ui({
      send: (run, msg) => this.runs.toScript(run, msg),
      script: (run) => {
        const r = this.runs.live.get(run);
        return r?.about && { ...r.about, id: r.script, quiet: !!r.about.quiet || ["schedule", "startup", "always"].includes(r.source) };
      },
      runtime: () => runtimeDir(this.dataDir),
      note: (run, text) => this.runs.note(run, text),
      windowsChanged: (run, windows) => this.runs.setWindows(run, windows),
    });
    this.runs.ui = this.ui;
    this.scheduler = new Scheduler(this.store, (s) => this.runScheduled(s));
    this.remote = new Remote(this, join(dataDir, "remote"));
  }

  get mcpUrl() {
    return `http://127.0.0.1:${this.settings.port}/mcp`;
  }

  private loadSettings(overrides: Partial<Settings>): Settings {
    const path = join(this.dataDir, "settings.json");
    let saved: Partial<Settings> = {};
    try {
      saved = JSON.parse(readFileSync(path, "utf8"));
    } catch {}
    const home = process.env.USERPROFILE ?? process.env.HOME ?? ".";
    const s: Settings = {
      workspace: resolve(overrides.workspace ?? saved.workspace ?? join(home, "yenae-scripts")),
      port: overrides.port ?? saved.port ?? 47321,
      token: saved.token ?? crypto.randomUUID().replace(/-/g, ""),
    };
    // Don't persist a dev override of the workspace.
    writeFileSync(path, JSON.stringify({ ...s, workspace: saved.workspace ?? s.workspace }, null, 2));
    return s;
  }

  /** Listens on another port from now on (0 while the system picks one). */
  setPort(port: number) {
    this.settings.port = port;
    if (!port) return;
    const path = join(this.dataDir, "settings.json");
    let saved: any = {};
    try {
      saved = JSON.parse(readFileSync(path, "utf8"));
    } catch {}
    writeFileSync(path, JSON.stringify({ ...saved, port }, null, 2));
    // AI apps connected to the old address: point them at the new one (in the background).
    setTimeout(() => resyncAiClients(this.mcpConn), 1000);
  }

  saveSettings(patch: Partial<Pick<Settings, "workspace">>) {
    if (patch.workspace) {
      this.settings.workspace = resolve(patch.workspace);
      writeFileSync(join(this.dataDir, "settings.json"), JSON.stringify(this.settings, null, 2));
      this.openWorkspace();
    }
  }

  onChange(fn: () => void) {
    this.changeListeners.add(fn);
    return () => this.changeListeners.delete(fn);
  }

  /**
   * Takes over the scripts an update left running, with what they have open. Before start(),
   * with the shell attached.
   */
  async adopt() {
    await this.runs.adopt();
    for (const r of this.runs.live.values()) if (r.source === "always") this.keepWatch(r.script, r.id);
    removeOldBuns(this.dataDir);
  }

  start() {
    this.openWorkspace();
    this.scheduler.start();
    this.runAtStartup().catch(() => {});
    this.startAlwaysOn().catch(() => {});
    this.remote.start();
  }

  // ---- always on: started with the app, started again whenever it stops ----
  private closing = false;
  /** Runs the engine stopped itself (turned off, restarted after a change): not the person's Stop. */
  private ownStops = new Set<string>();
  /** Runs that always-on scripts are started again after. */
  private watched = new Set<string>();
  /** Quick exits in a row per script, to wait longer between tries. */
  private quickExits = new Map<string, number>();
  private get alwaysOnPath() {
    return join(this.dataDir, "always-on.json");
  }
  private readAlwaysOn(): Record<string, Record<string, unknown>> {
    try {
      return JSON.parse(readFileSync(this.alwaysOnPath, "utf8")) ?? {};
    } catch {
      return {};
    }
  }
  alwaysOnScripts() {
    return Object.keys(this.readAlwaysOn());
  }

  /** Turns a script's always-on on (starting it now) or off (stopping it). */
  setAlwaysOn(script: string, on: boolean, params: Record<string, unknown> = {}) {
    script = this.idOf(script);
    if (on) {
      const s = this.script(script);
      if (s.error) throw new Error(`Can't run ${s.name}: ${s.error}`);
    }
    const all = this.readAlwaysOn();
    if (on) all[script] = params;
    else delete all[script];
    writeFileSync(this.alwaysOnPath, JSON.stringify(all, null, 2));
    this.quickExits.delete(script);
    if (on) this.keepOn(script);
    else for (const r of this.runs.live.values()) if (r.script === script && r.source !== "agent") this.stopOwn(r.id);
    for (const l of this.changeListeners) l();
  }

  private stopOwn(runId: string) {
    this.ownStops.add(runId);
    this.runs.stop(runId);
  }

  private async startAlwaysOn() {
    await this.scanning?.catch(() => {});
    for (const script of this.alwaysOnScripts()) this.keepOn(script);
  }

  /** Starts an always-on script if it isn't running, and starts it again when it ends. */
  private keepOn(script: string) {
    const params = this.readAlwaysOn()[script];
    if (!params || this.closing || !this.scripts.some((x) => x.id === script)) return;
    // Started by hand meanwhile (it may have taken over the last run's window): that one counts.
    const live = [...this.runs.live.values()].find((r) => r.script === script && r.source !== "agent");
    if (live) return this.keepWatch(script, live.id);
    let run;
    try {
      run = this.run(script, params, "always");
    } catch {
      return;
    }
    this.keepWatch(script, run.id);
  }

  /** Starts an always-on script again when this run of it ends. */
  private keepWatch(script: string, runId: string) {
    if (this.watched.has(runId)) return;
    this.watched.add(runId);
    this.runs.whenDone(runId).then((r) => {
      this.watched.delete(runId);
      const own = this.ownStops.delete(runId);
      if (this.closing || !this.readAlwaysOn()[script]) return;
      // The person pressed Stop: that turns it off.
      if (r.status === "stopped" && !own) return this.setAlwaysOn(script, false);
      // Ended quickly: wait longer each time (5 s up to 5 min), so a script that can't stay up
      // doesn't loop. One that ran a while starts again at once.
      const ranLong = (r.endedAt ?? Date.now()) - r.startedAt > 60_000;
      const n = ranLong || own ? 0 : (this.quickExits.get(script) ?? 0) + 1;
      this.quickExits.set(script, n);
      setTimeout(() => this.keepOn(script), n === 0 ? 1000 : Math.min(300_000, 5000 * 2 ** (n - 1)));
    });
  }

  // ---- running scripts follow their code ----
  private following?: Timer;
  /** Scripts whose new code failed right after a restart: the next change starts them again. */
  private failedStarts = new Map<string, { file: string; ownCode?: string; params: Record<string, unknown>; away: boolean; at: number }>();

  /** Has running scripts follow their code once the files have been still for a moment. */
  private followSoon(ms = 600) {
    clearTimeout(this.following);
    this.following = setTimeout(() => this.followCode(), ms);
  }

  /**
   * Restarts running scripts whose code changed. Only those that stay open (always on, or with a
   * window, tray icon or hotkey): any other is doing a job, which would start over halfway. It
   * finishes, and the app offers a restart. Windows' views update by themselves (see ui.ts).
   */
  private followCode() {
    if (this.closing) return;
    let again = false;
    for (const run of this.runs.checkCode()) {
      // With a mistake, or an agent still at work on it, the next change or the agent's end comes back here.
      if (run.stopping || this.restarting.has(run.id) || this.agentAtWork(run.script)) continue;
      const script = this.scripts.find((s) => s.id === run.script);
      if (!script || script.error) continue;
      if (run.source !== "always" && !this.ui.hasOpen(run.id)) {
        // Just started: what it opens may still be on its way. One that opens something later did its
        // work first, and a restart would repeat that.
        if (Date.now() - run.startedAt < STARTING_MS) again = true;
      } else if (this.ui.isAnswering(run.id) && Date.now() - run.changed!.at < ANSWERING_MS) again = true;
      else {
        this.runs.note(run.id, "The script changed, so it starts again with the new version.");
        this.restart(run.id, run.about!.away, true).then(
          (next) => {
            this.runs.note(next.id, "Started again by itself, because the script changed.");
            this.noteFailedStart(next);
          },
          () => {},
        );
      }
    }
    for (const [id, last] of this.failedStarts) {
      const script = this.scripts.find((s) => s.id === id);
      if (Date.now() - last.at > RETRY_FOR_MS) this.failedStarts.delete(id);
      else if (script && !script.error && !this.agentAtWork(id) && codeOf(last.file, false) !== last.ownCode) this.noteFailedStart(this.run(id, last.params, "manual", last.away, true));
    }
    if (again) this.followSoon(1000);
  }

  /** An agent is changing this script, or a chat, which can change any, is working. */
  private agentAtWork(script: string) {
    return !!this.runs.agentOn(script) || [...this.runs.live.values()].some((r) => r.script === CHAT && r.status === "running" && !r.stopping);
  }

  /**
   * If new code fails right away, its fix starts the script again (always-on scripts do so anyway).
   * Not after the person's own Restart: that can be a one-off job, which isn't to start unasked.
   */
  private noteFailedStart(run: LiveRun) {
    const live = this.runs.live.get(run.id);
    this.runs.whenDone(run.id).then((r) => {
      const { file, ownCode, params, away } = live?.about ?? {};
      if (r.status !== "failed" || r.source === "always" || !file || !params || r.endedAt! - r.startedAt > STARTING_MS) return;
      this.failedStarts.set(r.script, { file, ownCode, params, away: !!away, at: Date.now() });
      // It may have been fixed by now.
      this.followSoon();
    });
  }

  private restarting = new Map<string, Promise<LiveRun>>();

  /**
   * Starts a running script again with its new code and the same values. Its windows stay open,
   * and the new run takes over the ones it opens too. `quiet`: nobody asked for it.
   */
  restart(runId: string, away = false, quiet = false): Promise<LiveRun> {
    const under = this.restarting.get(runId);
    if (under) return under;
    const next = (async () => {
      await this.scanning?.catch(() => {});
      const run = this.runs.live.get(runId);
      if (!run?.about?.params) throw new Error("This run can't be restarted. Stop it and run it again.");
      const { script, source, about } = run;
      // Missing when its package can't be read at all.
      const now = this.scripts.find((s) => s.id === script);
      if (!now || now.error) throw new Error(`Can't restart it, because its new code has a mistake${now ? `: ${now.error}` : ""}. It keeps running as it was.`);
      const always = source === "always";
      if (this.watched.has(runId)) this.ownStops.add(runId);
      const give = this.ui.hold(runId);
      const ended = this.runs.whenDone(runId);
      this.runs.stop(runId);
      await ended;
      try {
        const started = this.run(script, about.params!, always ? "always" : "manual", away, quiet);
        give(started.id);
        return started;
      } catch (e) {
        give(runId);
        throw e;
      }
    })().finally(() => this.restarting.delete(runId));
    this.restarting.set(runId, next);
    return next;
  }

  // ---- presets: named sets of values a person saved for a script ----
  private get presetsPath() {
    return join(this.dataDir, "presets.json");
  }
  presets(): Record<string, Preset[]> {
    try {
      return JSON.parse(readFileSync(this.presetsPath, "utf8"));
    } catch {
      return {};
    }
  }
  /** Replaces a script's presets (names trimmed, kept unique, empty ones dropped). */
  setPresets(script: string, list: Preset[]) {
    script = this.idOf(script);
    if (list?.length) this.script(script);
    const all = this.presets();
    const seen = new Set<string>();
    const clean = (Array.isArray(list) ? list : [])
      .map((p) => ({ name: String(p?.name ?? "").trim().slice(0, 60), values: p?.values && typeof p.values === "object" ? p.values : {} }))
      .filter((p) => p.name && !seen.has(p.name.toLowerCase()) && seen.add(p.name.toLowerCase()));
    if (clean.length) all[script] = clean;
    else delete all[script];
    writeFileSync(this.presetsPath, JSON.stringify(all, null, 2));
    for (const l of this.changeListeners) l();
    return clean;
  }

  // ---- run when the computer starts ----
  private get startupPath() {
    return join(this.dataDir, "startup.json");
  }
  private readStartup(): { scripts: Record<string, Record<string, unknown>>; boot: number } {
    try {
      const v = JSON.parse(readFileSync(this.startupPath, "utf8"));
      return { scripts: v.scripts ?? {}, boot: v.boot ?? 0 };
    } catch {
      return { scripts: {}, boot: 0 };
    }
  }
  private writeStartup(v: { scripts: Record<string, Record<string, unknown>>; boot: number }) {
    writeFileSync(this.startupPath, JSON.stringify(v, null, 2));
  }

  /** Scripts that run once each time the computer starts, with the values they were set up with. */
  startupScripts() {
    return Object.keys(this.readStartup().scripts);
  }

  setStartup(script: string, on: boolean, params: Record<string, unknown> = {}) {
    script = this.idOf(script);
    if (on) this.script(script);
    const v = this.readStartup();
    if (on) v.scripts[script] = params;
    else delete v.scripts[script];
    // Turning one on now counts this start as done, so it doesn't run straight away.
    if (!v.boot) v.boot = bootTime();
    this.writeStartup(v);
    for (const l of this.changeListeners) l();
  }

  /**
   * The first time the engine starts after the computer did (not after an app restart or an
   * update), runs the startup scripts.
   */
  private async runAtStartup() {
    const v = this.readStartup();
    const boot = bootTime();
    // Boot time read twice can differ by a second or two.
    if (Math.abs(boot - v.boot) < 120_000) return;
    this.writeStartup({ ...v, boot });
    await this.scanning?.catch(() => {});
    for (const [script, params] of Object.entries(v.scripts)) {
      if (!this.scripts.some((x) => x.id === script) || this.runs.isRunning(script)) continue;
      try {
        this.run(script, params, "startup");
      } catch {}
    }
  }

  stop() {
    this.closing = true;
    clearTimeout(this.following);
    this.scheduler.stop();
    if (!this.handedOver) this.runs.quit();
    this.watcher?.close();
    this.remote.stop();
  }

  // ---- updates: the next engine carries on with the running scripts ----
  private handedOver = false;

  /**
   * Leaves the running scripts to the next engine, which the app starts right after (see
   * host.ts). From here on this one starts nothing. Throws, and carries on, if it can't now.
   */
  async handOver(places: Record<string, WindowPlace> = {}) {
    const { reason } = this.busy();
    if (reason) throw new Error(`Can't update right now: ${reason}.`);
    this.closing = true;
    this.scheduler.stop();
    this.ui.setPlaces(places);
    try {
      await this.runs.handOver();
      this.handedOver = true;
      // The next engine's helper takes this computer's place in the network.
      await this.remote.stop();
    } catch (e) {
      this.closing = false;
      this.scheduler.start();
      this.startAlwaysOn();
      throw e;
    }
  }

  private openWorkspace() {
    mkdirSync(this.settings.workspace, { recursive: true });
    ensureWorkspace(this.settings.workspace, { url: this.mcpUrl, token: this.settings.token });
    if (this.opts.examples !== false) seedExamples(this.settings.workspace);
    this.applyMovesFile();
    ensureBridge(this.settings.workspace);
    this.emptyOldTrash();
    this.watcher?.close();
    let debounce: Timer | undefined;
    try {
      this.watcher = watch(this.settings.workspace, { recursive: true }, (_e, file) => {
        const f = String(file ?? "").replace(/\\/g, "/");
        if (/(^|\/)(node_modules|\.yenae|\.git)(\/|$)/.test(f)) return;
        clearTimeout(debounce);
        debounce = setTimeout(() => this.rescan(), 400);
      });
    } catch {
      this.watcher = null; // Still works; changes show after a manual refresh.
    }
    this.rescan();
  }

  /**
   * After an agent reorganised scripts (see "Update my scripts"), .yenae/moves.json says which
   * old script id is which new one: their history, schedule and settings follow, once.
   */
  private applyMovesFile() {
    const path = join(this.settings.workspace, ".yenae", "moves.json");
    if (!existsSync(path)) return;
    try {
      const raw = JSON.parse(readFileSync(path, "utf8"));
      const moved = Object.fromEntries(
        Object.entries(raw ?? {})
          .filter(([a, b]) => typeof a === "string" && typeof b === "string")
          .map(([a, b]) => [a, idOfPlace(this.store, this.settings.workspace, b as string)])
          .filter(([a, b]) => a !== b),
      ) as Record<string, string>;
      this.applyMoves(moved);
      const done = { ...(this.store.getValue("moved") as Record<string, string> | null), ...moved };
      this.store.setValue("moved", done);
      renameSync(path, join(this.settings.workspace, ".yenae", `moves-applied-${Date.now()}.json`));
    } catch (e: any) {
      console.error(`Couldn't read .yenae/moves.json: ${e?.message ?? e}`);
    }
  }

  /** Scripts that moved: their history, schedule and settings follow. */
  private applyMoves(moved: Record<string, string>) {
    const entries = Object.entries(moved);
    if (!entries.length) return;
    const to = (id: string) => moved[id] ?? id;
    for (const [from, dest] of entries) this.store.renameScript(from, dest);
    const st = this.readStartup();
    this.writeStartup({ ...st, scripts: Object.fromEntries(Object.entries(st.scripts).map(([k, v]) => [to(k), v])) });
    const alwaysOn = this.readAlwaysOn();
    if (Object.keys(alwaysOn).length) writeFileSync(this.alwaysOnPath, JSON.stringify(Object.fromEntries(Object.entries(alwaysOn).map(([k, v]) => [to(k), v])), null, 2));
    const presets = this.presets();
    if (Object.keys(presets).length) writeFileSync(this.presetsPath, JSON.stringify(Object.fromEntries(Object.entries(presets).map(([k, v]) => [to(k), v])), null, 2));
  }

  rescan(): Promise<void> {
    void this.ui.refresh();
    const next = (async () => {
      await this.scanning?.catch(() => {});
      const { projects, scripts } = await scanWorkspace(this.settings.workspace, this.store);
      this.projects = projects;
      this.scripts = scripts;
      for (const l of this.changeListeners) l();
      this.followSoon();
    })();
    this.scanning = next;
    return next;
  }

  /** A script by its id, or by where it is now ("folder#export"), which differs once it was renamed. */
  script(id: string): ScriptInfo {
    const posix = id.replace(/\\/g, "/");
    const [folder, exp = "default"] = posix.split("#");
    const project = this.projects.find((p) => p.folder === folder)?.id;
    const s = this.scripts.find((x) => x.id === id || x.id === posix) ?? this.scripts.find((x) => x.project === project && x.export === exp);
    if (!s) throw new Error(`No script "${id}". Scripts live in <package>/scripts/.`);
    return s;
  }

  /** The id of a script given by its id or place; what's no longer there keeps what it was called. */
  idOf(script: string) {
    try {
      return this.script(script).id;
    } catch {
      return script;
    }
  }

  run(scriptId: string, params: Record<string, unknown>, source: RunSource, away = false, quiet = false) {
    if (this.closing) throw new Error("Yenae Script is updating. Try again in a moment.");
    const script = this.script(scriptId);
    if (script.error) throw new Error(`Can't run ${script.id}: ${script.error}`);
    const project = this.projects.find((p) => p.id === script.project)!;
    // Only the fields the script has now: a value saved for a field it dropped isn't passed on.
    const known = Object.fromEntries(Object.entries(params).filter(([k]) => k in (script.params ?? {})));
    this.failedStarts.delete(script.id);
    return this.runs.start(script, project, known, source, away, quiet);
  }

  private async runScheduled(s: ScheduleRow): Promise<string | null> {
    // Still going: skip this slot. One that only shows a window the next run takes over doesn't count.
    for (const r of this.runs.live.values())
      if (r.script === s.script && r.source !== "agent" && (r.source === "always" || r.pendingAsk || !this.ui.sharesWindow(r.id))) return null;
    await this.scanning;
    try {
      return this.run(s.script, s.params, "schedule").id;
    } catch {
      return null;
    }
  }

  setSchedule(script: string, every: string, params: Record<string, unknown>, enabled: boolean) {
    const row = this.scheduler.set(this.script(script).id, every, params, enabled);
    for (const l of this.changeListeners) l();
    return row;
  }

  state() {
    return {
      workspace: this.settings.workspace,
      mcpUrl: this.mcpUrl,
      projects: this.projects.map(({ id, name }) => ({ id, name })),
      scripts: this.scripts.map(({ path: _path, ...s }) => s),
      // Each schedule carries its last run, so a failing one can't hide behind its interval.
      schedules: this.store.schedules().map((s) => ({ ...s, last: this.lastRun(s.lastRunId) })),
      // The newest run of every script, for tiles and the list view.
      lastRuns: Object.fromEntries(
        this.store.lastRuns().map((r) => [r.script, this.runs.live.has(r.id) ? summarize(this.runs.get(r.id)!) : r]),
      ),
      recent: this.store.listRuns(undefined, 12).map((r) => (this.runs.live.has(r.id) ? summarize(this.runs.get(r.id)!) : r)),
      live: [...this.runs.live.keys()].map((id) => this.runs.get(id)),
      harnesses: detectAgents(),
      startup: this.startupScripts(),
      alwaysOn: this.alwaysOnScripts(),
      // Scripts that moved to packages of their own, so the window can carry over what it remembers.
      moved: (this.store.getValue("moved") as Record<string, string> | null) ?? {},
      // Scripts in an older layout this app no longer reads: "Update my scripts" converts them.
      legacy: findLegacy(this.settings.workspace),
      // Scripts on the SDK's old API: the same "Update them" brings them up to date.
      oldApi: this.oldApiScripts().map((s) => s.id),
      presets: this.presets(),
      platform: process.platform,
    };
  }

  /** AI apps' requests being answered: a restart would leave them without the answer. */
  aiRequests = 0;

  /**
   * Whether now is a bad moment to restart the engine (the app asks before applying an
   * update). Running scripts are fine: they carry on through it. So are schedules: one that
   * comes due meanwhile runs as soon as the new engine is up.
   */
  busy(): { busy: boolean; reason?: string } {
    const reason = this.runs.stuckHere ?? (this.aiRequests ? "an AI app is using it" : null);
    return reason ? { busy: true, reason } : { busy: false };
  }

  private projectOf(scriptId: string) {
    const script = this.script(scriptId);
    return { script, project: this.projects.find((p) => p.id === script.project)! };
  }

  /** The files of a script's package, for the app's editor; `main` is where defineScript is. */
  packageFiles(scriptId: string) {
    const { script, project } = this.projectOf(scriptId);
    return { package: project.name, main: toPosix(relative(project.dir, script.file)), files: listPackageFiles(project.dir) };
  }

  /** One file of a script's package (`path` is package-relative). */
  readFile(scriptId: string, path: string) {
    return readPackageFile(this.projectOf(scriptId).project.dir, path);
  }

  /** Saves a file of a script's package and says whether the script still loads (the error if not). */
  async writeFile(scriptId: string, path: string, text: string) {
    writePackageFile(this.projectOf(scriptId).project.dir, path, text);
    await this.rescan();
    this.keepOn(scriptId);
    return { error: this.scripts.find((x) => x.id === scriptId)?.error ?? null };
  }

  /** Changes the name a script shows. Its id stays, so all the app keeps for it does too. */
  async renameScript(scriptId: string, name: string) {
    const to = cleanName(name);
    const { script, project } = this.projectOf(scriptId);
    if (to !== script.name) await renameScriptFile(script, project, to);
    await this.rescan();
  }

  /** Changes the name a package shows. Its folder and id stay. */
  async renamePackage(id: string, name: string) {
    const to = cleanName(name);
    const project = this.projects.find((p) => p.id === id);
    if (!project) throw new Error(`No package "${id}".`);
    if (to !== project.name) renamePackageFile(project, to);
    await this.rescan();
  }

  private get trashDir() {
    return join(this.settings.workspace, ".yenae", "trash");
  }

  /**
   * Deletes a script: anything it has running stops, its schedule is turned off, and it moves
   * to `.yenae/trash/` with its settings, so it can be put back. Alone in its package: the whole
   * package goes. One of several: its file goes and the line exporting it is taken out of the
   * entry. Returns the id to restore it with. If it can't be moved, nothing changes.
   */
  async deleteScript(scriptId: string) {
    const script = this.script(scriptId);
    scriptId = script.id;
    const project = this.projects.find((p) => p.id === script.project)!;
    const alone = this.scripts.filter((s) => s.project === script.project).length === 1;
    let removed: Deleted["removed"] = null;
    let entry = "";
    if (!alone) {
      if (script.file === script.path) throw new Error("This script is written in its package's main file, next to others. Ask your agent to remove it.");
      entry = readFileSync(script.path, "utf8");
      const mod = toPosix(relative(dirname(script.path), script.file)).replace(/\.[mc]?[tj]sx?$/, "");
      const lines = entry.split("\n");
      const at = lines.findIndex((l) => /^\s*export\b/.test(l) && new RegExp(`["']\\.?\\.?/?${mod.replace(/^\.\//, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\.[mc]?[tj]sx?)?["']`).test(l));
      if (at < 0) throw new Error("Couldn't find where this script is exported. Ask your agent to remove it.");
      removed = { file: toPosix(relative(project.dir, script.file)), line: lines[at]! };
      lines.splice(at, 1);
      writeFileSync(script.path, lines.join("\n"));
    }
    const alwaysOn = this.readAlwaysOn()[scriptId] ?? null;
    if (alwaysOn) this.setAlwaysOn(scriptId, false);
    const running = [...this.runs.live.values()].filter((r) => r.script === scriptId);
    const ended = Promise.all(running.map((r) => this.runs.whenDone(r.id)));
    for (const r of running) this.runs.stop(r.id);
    const schedule = this.store.schedules().find((x) => x.script === scriptId) ?? null;
    if (schedule?.enabled) this.scheduler.set(scriptId, schedule.every, schedule.params, false);
    const startup = this.readStartup().scripts[scriptId] ?? null;
    if (startup) this.setStartup(scriptId, false);
    const presets = this.presets()[scriptId] ?? [];
    if (presets.length) this.setPresets(scriptId, []);
    const trashId = String(Date.now());
    const dir = join(this.trashDir, trashId);
    mkdirSync(join(dir, "files"), { recursive: true });
    const deleted: Deleted = { script: scriptId, project: project.id, folder: project.folder, removed, schedule, startup, alwaysOn, presets };
    writeFileSync(join(dir, "meta.json"), JSON.stringify(deleted, null, 2));
    await Promise.race([ended, Bun.sleep(STOP_TIMEOUT)]);
    try {
      if (alone) await move(project.dir, join(dir, "files", "package"));
      else await move(script.file, join(dir, "files", "script"));
    } catch (e) {
      if (!alone) writeFileSync(script.path, entry);
      rmSync(dir, { recursive: true, force: true });
      await this.rescan();
      this.putSettingsBack(deleted);
      throw e;
    }
    await this.rescan();
    return trashId;
  }

  /** Puts a deleted script back: its files, its schedule (if it was on), and settings. */
  async restoreScript(trashId: string) {
    if (!/^\d+$/.test(trashId)) throw new Error("Nothing to restore.");
    const dir = join(this.trashDir, trashId);
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Deleted;
    const project = meta.removed ? this.projects.find((p) => p.id === meta.project) : undefined;
    const pkgDir = project?.dir ?? insideWorkspace(this.settings.workspace, meta.folder ?? meta.project);
    if (!meta.removed) {
      removeIfEmpty(pkgDir);
      if (existsSync(pkgDir) && readdirSync(pkgDir).length) throw new Error("A package with that name exists again, so it can't be put back.");
      await move(join(dir, "files", "package"), pkgDir);
    } else {
      const target = join(pkgDir, meta.removed.file);
      if (existsSync(target)) throw new Error("A file with that name exists again, so it can't be put back.");
      mkdirSync(dirname(target), { recursive: true });
      await move(join(dir, "files", "script"), target);
      const entry = project?.entry;
      if (entry) writeFileSync(entry, readFileSync(entry, "utf8").replace(/\n*$/, "\n") + meta.removed.line + "\n");
    }
    rmSync(dir, { recursive: true, force: true });
    await this.rescan();
    this.putSettingsBack(meta);
    return meta.script;
  }

  private putSettingsBack(meta: Deleted) {
    if (meta.schedule?.enabled) this.scheduler.set(meta.script, meta.schedule.every, meta.schedule.params, true);
    if (meta.startup) this.setStartup(meta.script, true, meta.startup);
    if (meta.alwaysOn) this.setAlwaysOn(meta.script, true, meta.alwaysOn);
    if (meta.presets?.length) this.setPresets(meta.script, meta.presets);
  }

  /** Deleted scripts are kept for 30 days. */
  private emptyOldTrash() {
    if (!existsSync(this.trashDir)) return;
    for (const name of readdirSync(this.trashDir)) {
      const p = join(this.trashDir, name);
      try {
        const { project, folder, removed } = JSON.parse(readFileSync(join(p, "meta.json"), "utf8")) as Deleted;
        // Left behind if a program still used it when the package was deleted.
        if (!removed) removeIfEmpty(insideWorkspace(this.settings.workspace, folder ?? project));
      } catch {} // A delete that failed halfway: no meta.json.
      try {
        if (Date.now() - statSync(p).mtimeMs > 30 * 86_400_000) rmSync(p, { recursive: true, force: true });
      } catch {}
    }
  }

  private lastRun(id: string | null) {
    if (!id) return null;
    const r = this.runs.get(id);
    return r ? summarize(r) : null;
  }

  /** A new script: a new package of its own, holding it (its id is the package's). */
  async newScript(prompt: string, pick?: AgentPick) {
    const folder = createPackage(this.settings.workspace, prompt);
    await this.rescan();
    const project = this.projects.find((p) => p.folder === folder);
    const id = this.scripts.find((s) => s.project === project?.id)?.id ?? folder;
    const run = pick ? this.editWith(id, pick, prompt, { isNew: true }) : null;
    return { id, run };
  }

  /**
   * The app's chat: one message to the person's agent, working in the scripts folder with the
   * app's own tools (run, schedule, write scripts…). A conversation continues: the agent's own
   * session when it can resume one, else a short recap of the earlier messages.
   */
  chat(pick: AgentPick, message: string, conversation?: string, title?: string, after?: RunSummary) {
    const text = message.trim();
    if (!text) throw new Error("Say what you'd like done.");
    const prev = conversation
      ? this.store
          .listRuns(CHAT, 200)
          .filter((r) => r.params.conversation === conversation)
          .reverse()
      : [];
    // Still replying: the message goes to that reply (or answers what it asked).
    const current = prev.find((r) => this.runs.live.has(r.id) && !this.runs.live.get(r.id)!.stopping);
    if (current) {
      this.runs.say(current.id, text);
      return { run: current.id, conversation: conversation! };
    }
    // Its own session continues only with the same agent; another gets the recap.
    const session = sessionOf([...prev].reverse().find((r) => typeof r.params.session === "string" && r.params.agent === agentShort(pick.harness)), pick);
    const runId = newRunId();
    const recap = prev.length
      ? `\nEarlier in this conversation (most recent last):\n${prev
          .slice(-6)
          .map((r) => `- They asked: ${String(r.params.task).slice(0, 300)}\n  You answered: ${lastSaid(this.runs.get(r.id)?.events ?? []).slice(0, 400) || "(no reply)"}`)
          .join("\n")}\n`
      : "";
    const prompt = `You are the assistant inside Yenae Script, an app that runs the person's small TypeScript scripts. You are working in their scripts folder. Read AGENTS.md there for how scripts are written (packages, defineScript).

Do what they ask using the yenae-script tools (list_scripts, run_script, get_run, answer_question, stop_run, list_runs, set_schedule, set_always_on, read_file, write_file) and by editing files in the scripts folder. To change or add a script, edit its package's files (keep the package layout); add npm packages with \`bun add\` in the package folder.
Keep scripts minimal: exactly what was asked, with sensible defaults and no extra settings.
You are running in the background and nobody can approve requests, so use only the tools you already have. Don't ask questions: make sensible choices and say what you chose. Only if you truly can't go on without them, ask with the yenae-script ask_person tool (run_id "${runId}").
Answer briefly, in plain words: the person may not be technical.
${session ? "" : recap}
Their message:
${text}
${after ? this.unfinished(after) : ""}`;
    const { agent, argv, stdin } = agentCommand(pick, this.settings.workspace, prompt, session);
    const run = this.runs.startAgent(CHAT, agent, argv, this.settings.workspace, stdin, title ?? text, runId, { conversation: conversation ?? runId, session, continues: after?.id, ...(title ? { message: text } : {}) }, this.steer(pick, prompt));
    this.runs.whenDone(run.id).then(() => this.rescan());
    return { run: run.id, conversation: conversation ?? runId };
  }

  /** The chat's messages, newest first (each is one agent run). */
  chats(limit = 100) {
    return this.store.listRuns(CHAT, limit);
  }

  /** Scripts that use the SDK's old API (field builders, ask.text, show.table, page, actions). */
  oldApiScripts() {
    return this.scripts.filter((s) => s.oldApi);
  }

  /**
   * Brings old scripts up to date (in the chat): converts scripts in an older layout to
   * packages, recording old -> new ids in .yenae/moves.json so their history and settings
   * follow, and rewrites scripts that use the SDK's old API.
   */
  updateScripts(pick: AgentPick) {
    const legacy = findLegacy(this.settings.workspace);
    const old = this.oldApiScripts();
    if (!legacy.length && !old.length) throw new Error("Your scripts are already up to date.");
    const parts: string[] = [];
    if (legacy.length)
      parts.push(`Convert my scripts to the package layout described in AGENTS.md. These are in an older layout:
${legacy.map((l) => `- ${l}`).join("\n")}

For each: make (or reuse) a package folder with package.json ("main": "src/index.ts", dependencies including "@yenae/script": "file:../.yenae/sdk" and any packages the script used), tsconfig.json, src/index.ts exporting the scripts, and the scripts under src/scripts/. Scripts that belong together may share a package. Keep each script's behaviour exactly the same; a script without defineScript becomes one (no form fields unless it needs them). Move shared code into src/lib/.
Then write .yenae/moves.json: a JSON object mapping each old script id (its old path, as listed above, e.g. "week-number.ts" or "tools/scripts/a.ts") to its new id ("package" for a package's default export, "package#name" for a named one).
Move the old files and folders into .yenae/before-packages/ (don't delete them). Run bun install in each new package.`);
    if (old.length || legacy.length)
      parts.push(`Update ${legacy.length ? "every script (including the converted ones) that uses" : "these scripts, which use"} the old script API, as described in "Updating old scripts" in AGENTS.md:
${old.map((s) => `- ${s.id} (${toPosix(relative(this.settings.workspace, s.file))})`).join("\n") || "- (check each converted script)"}

Keep each script's behaviour the same. A page becomes a window with a view file; actions become the window's api.`);
    parts.push("Finally, check with list_scripts that every script loads, and run any script you changed that needs no answers to check it works.");
    return this.chat(pick, parts.join("\n\n"), undefined, "Update my scripts");
  }

  /**
   * Has a coding agent write or change a script, in the background: no terminal window.
   * It shows as a run of the script (live steps, Stop, history). Returns the run id. While a
   * change is under way, another goes to the agent making it, so two never work on the same script.
   */
  editWith(scriptId: string, pick: AgentPick, instructions: string, { isNew = false, after }: { isNew?: boolean; after?: RunSummary } = {}) {
    const script = this.script(scriptId);
    scriptId = script.id;
    const task = instructions.trim() || "Improve this script.";
    const current = this.runs.agentOn(script.id);
    if (current) {
      this.runs.tell(current.id, task);
      return current.id;
    }
    const ws = this.settings.workspace;
    const where = `the ${script.export === "default" ? "default export" : `"${script.export}" export`} of the package ${this.projectOf(script.id).project.folder}/ (written in ${toPosix(relative(ws, script.file))})`;
    const runId = newRunId();
    const prompt = `You are working in a Yenae Script workspace (a folder of small TypeScript scripts). Read AGENTS.md first: it explains defineScript, the form fields, ask, show and windows.
If the script uses the old API (field builders like text(), ask.text, show.table, page or actions), update it to the current one as described in "Updating old scripts" in AGENTS.md.

Task: ${task}

The script is ${where}.
${isNew ? "It holds a placeholder: replace it with the real script (keep the package layout). Its name and description are only cut from the task: write your own, with a name of two to four words that says what it does. Leave the package folder's name as it is." : "Change it there."}

Keep it minimal: do exactly what was asked, plus only what the task clearly can't do without. No extra features, options or settings that weren't asked for.
People want to run it right away, without setting anything up. Only add a form field for something that truly differs from run to run (like which folder), and give every field a sensible default so Run works straight away. Pick good values yourself instead of asking for them.
${isNew ? "" : "Don't add new form fields or features unless the change asks for them.\n"}Make it work on both Windows and Linux when feasible (see AGENTS.md): Bun/Node APIs and path.join, not shell commands or hardcoded paths.
Give it a clear name, a one-line description in plain words, an icon, and plain labels on its fields (with units, like "Older than (days)").
When it's written, if you have the yenae-script MCP tools (run_script, get_run), use them to run it once and check it works; fix it if not. If it needs an npm package, add it with \`bun add <pkg>\` in the package folder.
You are running in the background and nobody can approve requests, so use only the tools you already have: reading and editing files, bun, and the yenae-script tools.
Don't ask the person questions: make sensible choices yourself and mention them at the end. Only if you truly can't go on without them, ask with the yenae-script ask_person tool (run_id "${runId}"); it waits for their answer.
The person using this app may not be technical. Finish with one or two plain sentences saying what the script does now.
${after ? this.unfinished(after) : ""}`;
    // A follow-up continues the last change's session (same agent, within a day), so the
    // agent remembers what it did and why.
    const last = isNew ? undefined : this.store.listRuns(scriptId, 50).find((r) => r.source === "agent");
    const session = sessionOf(after ?? (last && Date.now() - last.startedAt < 86_400_000 ? last : undefined), pick);
    const { agent, argv, stdin } = agentCommand(pick, this.settings.workspace, session && !after ? `${prompt}\nThis continues your earlier work on this script.\n` : prompt, session);
    const run = this.runs.startAgent(scriptId, agent, argv, this.settings.workspace, stdin, task, runId, { session, continues: after?.id, ...(isNew ? { isNew } : {}) }, this.steer(pick, prompt));
    // The agent changed files: pick them up when it's done (a script that is open restarts on them).
    this.runs.whenDone(run.id).then(async () => {
      await this.rescan();
      this.keepOn(scriptId);
    });
    return run.id;
  }

  /**
   * Carries on with an agent's work that failed or was stopped, as a new run: in the agent's own
   * session where it can, else from the task and the files as they are now (also with another
   * agent). Returns the run's id.
   */
  continueAgent(id: string, pick: AgentPick): string {
    const run = this.store.getRun(id);
    if (run?.source !== "agent") throw new Error("That work is no longer in the history. Ask for it again.");
    const conversation = String(run.params.conversation ?? run.id);
    // One that is stopping counts too: it was stopped to end, not to start again.
    const working = [...this.runs.live.values()].find((r) => r.source === "agent" && r.script === run.script && (run.script !== CHAT || r.params.conversation === conversation));
    // Pressed twice, or on another device: it's already going.
    if (working?.params.continues === id) return working.id;
    if (working) throw new Error("The AI is busy with something newer here. Try again when it's done.");
    if (run.status !== "failed" && run.status !== "stopped") throw new Error("It has already finished.");
    const task = String(run.params.message ?? run.params.task);
    if (run.script === CHAT) return this.chat(pick, task, conversation, run.params.message ? String(run.params.task) : undefined, run).run;
    return this.editWith(run.script, pick, task, { isNew: !!run.params.isNew, after: run });
  }

  /** What an agent carrying on with unfinished work is told about it. */
  private unfinished(run: RunSummary) {
    const said: string[] = [];
    for (let r = this.runs.get(run.id); r; r = typeof r.params.continues === "string" ? this.runs.get(r.params.continues) : null)
      said.unshift(...r.events.flatMap((e) => (e.t === "you" ? [`- ${e.text}`] : [])));
    return `
This was started before but not finished: ${run.status === "stopped" && !run.error ? "the person stopped it" : `it ended with "${(run.error ?? "an error").slice(0, 500)}"`}.
What was done so far is still in the files. Check it first, then carry on from there instead of starting over.
${said.length ? `While it was being worked on, the person added:\n${said.join("\n")}\n` : ""}`;
  }

  /**
   * Continues an agent's work with what the person told it while it worked: its own session
   * when it has one, else the task again with their messages added.
   */
  private steer(pick: AgentPick, prompt: string) {
    return (session: string | undefined, messages: string[]) => {
      const said = messages.map((m) => `- ${m}`).join("\n");
      const text = session
        ? `The person sent you this while you were working (you were paused to read it):\n${said}\n\nTake it into account and carry on with the task. If you were stopped partway through a step, check where you were first.\n`
        : `${prompt}\nWhile you were working on this, the person added:\n${said}\n`;
      const { argv, stdin } = agentCommand(pick, this.settings.workspace, text, session);
      return { argv, stdin };
    };
  }

  /** The models an agent offers, for the picker. */
  agentModels(harness: string) {
    return agentModels(harness);
  }

  /** AI apps on this computer that can use Yenae Script, and how to connect each. */
  aiClients() {
    return aiClients(this.mcpConn);
  }

  connectAiClient(id: string) {
    connectAiClient(id, this.mcpConn);
    return this.aiClients();
  }

  private get mcpConn() {
    return { url: this.mcpUrl, token: this.settings.token, bun: process.execPath, workspace: this.settings.workspace };
  }

  /** Opens the script in a code editor if there is one; its full path either way. */
  open(scriptId: string) {
    const path = this.scriptPath(scriptId);
    return { path, editor: openInEditor(this.settings.workspace, path) };
  }

  /** Where a script's file is on disk, in the system's own form (for "Show in folder"). */
  scriptPath(scriptId: string) {
    return this.script(scriptId).file;
  }
}

/** When the computer last started (ms since 1970). */
function bootTime() {
  return Date.now() - uptime() * 1000;
}

function summarize(r: RunSummary & { events?: unknown; pendingAsk?: unknown }): RunSummary & { pendingAsk?: unknown } {
  const { events: _, ...rest } = r;
  return rest;
}

const agentShort = (id: string) => AGENTS.find((a) => a.id === id)?.short;

/** Errors that would come back every time the same session is resumed: it's gone, or full. */
const SESSION_UNUSABLE = /\bno (saved )?(conversation|session|thread|rollout)\b.*\bfound|\b(conversation|session|thread|rollout)\b.*\bnot found|prompt is too long|context (window|length)/i;

/** The session of an earlier run that the picked agent can resume, if any. */
function sessionOf(run: RunSummary | undefined, pick: AgentPick) {
  if (!run || typeof run.params.session !== "string" || run.params.agent !== agentShort(pick.harness)) return undefined;
  return run.error && SESSION_UNUSABLE.test(run.error) ? undefined : run.params.session;
}
