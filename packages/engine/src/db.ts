import { Database } from "bun:sqlite";
import { join } from "node:path";

export type RunStatus = "running" | "waiting" | "ok" | "failed" | "stopped";
/** "agent": a coding agent writing or changing the script (see agents.ts). */
export type RunSource = "manual" | "schedule" | "mcp" | "agent" | "startup" | "always";

export type RunEvent =
  | { t: "out" | "err"; text: string; at: number }
  | { t: "show"; item: unknown; at: number }
  | { t: "ask"; id: number; request: unknown; at: number }
  | { t: "answer"; id: number; value: unknown; at: number }
  | { t: "sys"; text: string; at: number }
  /** What the person told an agent while it worked. */
  | { t: "you"; text: string; at: number };

export interface RunSummary {
  id: string;
  script: string;
  params: Record<string, unknown>;
  source: RunSource;
  status: RunStatus;
  exitCode: number | null;
  error: string | null;
  startedAt: number;
  endedAt: number | null;
}

export interface ScheduleRow {
  script: string;
  /** An interval ("10m") or a cron ("0 9 * * 1-5"). */
  every: string;
  params: Record<string, unknown>;
  enabled: boolean;
  nextRun: number | null;
  lastRunId: string | null;
}

/** Another device the person added for remote access. Only a hash of its key is kept. */
export interface DeviceRow {
  id: string;
  name: string;
  keyHash: string;
  addedAt: number;
  seenAt: number;
}

export class Store {
  db: Database;

  constructor(dataDir: string) {
    this.db = new Database(join(dataDir, "yenae-script.db"), { create: true });
    // During an update the engine before this one can still be closing.
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, script TEXT NOT NULL, params TEXT NOT NULL, source TEXT NOT NULL,
        status TEXT NOT NULL, exit_code INTEGER, error TEXT,
        started_at INTEGER NOT NULL, ended_at INTEGER, events TEXT
      );
      CREATE INDEX IF NOT EXISTS runs_script ON runs(script, started_at DESC);
      CREATE TABLE IF NOT EXISTS schedules (
        script TEXT PRIMARY KEY, every TEXT NOT NULL, params TEXT NOT NULL,
        enabled INTEGER NOT NULL, next_run INTEGER, last_run_id TEXT
      );
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta_cache (
        path TEXT PRIMARY KEY, stamp TEXT NOT NULL, meta TEXT
      );
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
        added_at INTEGER NOT NULL, seen_at INTEGER NOT NULL
      );
    `);
    // Scripts are grouped by package now: the hand-made groups and order of older versions go.
    this.db.run("DELETE FROM kv WHERE key LIKE 'layout:%'");
    // Runs that were live when the app last quit are over, unless an update left them running (resumeRun).
    this.db.run(
      "UPDATE runs SET status = 'stopped', ended_at = started_at, error = 'App closed during run' WHERE status IN ('running','waiting')",
    );
  }

  insertRun(r: RunSummary) {
    this.db.run(
      "INSERT INTO runs (id, script, params, source, status, started_at) VALUES (?, ?, ?, ?, ?, ?)",
      [r.id, r.script, JSON.stringify(r.params), r.source, r.status, r.startedAt],
    );
  }

  /** Kept while the run goes, so it's still known if the app closes before it ends. */
  saveParams(r: RunSummary) {
    this.db.run("UPDATE runs SET params = ? WHERE id = ?", [JSON.stringify(r.params), r.id]);
  }

  /** A run that kept going through an update (opening the store marked it as stopped). */
  resumeRun(r: RunSummary) {
    this.db.run("UPDATE runs SET status = ?, ended_at = NULL, error = NULL WHERE id = ?", [r.status, r.id]);
  }

  finishRun(r: RunSummary, events: RunEvent[]) {
    this.db.run("UPDATE runs SET status = ?, exit_code = ?, error = ?, ended_at = ?, events = ?, params = ? WHERE id = ?", [
      r.status,
      r.exitCode,
      r.error,
      r.endedAt,
      JSON.stringify(events),
      JSON.stringify(r.params),
      r.id,
    ]);
  }

  listRuns(script: string | undefined, limit: number): RunSummary[] {
    const rows = script
      ? this.db
          .query("SELECT * FROM runs WHERE script = ? ORDER BY started_at DESC LIMIT ?")
          .all(script, limit)
      : this.db.query("SELECT * FROM runs ORDER BY started_at DESC LIMIT ?").all(limit);
    return (rows as any[]).map(toSummary);
  }

  /** The newest run of each script. */
  lastRuns(): RunSummary[] {
    const rows = this.db
      .query(
        // An agent changing a script isn't a run of it: it doesn't count as the last run.
        `SELECT r.* FROM runs r JOIN (SELECT script, MAX(started_at) AS m FROM runs WHERE source != 'agent' GROUP BY script) x
         ON r.script = x.script AND r.started_at = x.m AND r.source != 'agent'`,
      )
      .all();
    return (rows as any[]).map(toSummary);
  }

  getValue<T>(key: string): T | null {
    const row = this.db.query("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | null;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  setValue(key: string, value: unknown) {
    this.db.run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [key, JSON.stringify(value)]);
  }

  getRun(id: string): (RunSummary & { events: RunEvent[] }) | null {
    const row = this.db.query("SELECT * FROM runs WHERE id = ?").get(id) as any;
    if (!row) return null;
    return { ...toSummary(row), events: row.events ? JSON.parse(row.events) : [] };
  }

  /** Keep the newest `keep` runs per script. */
  pruneRuns(script: string, keep = 200) {
    this.db.run(
      `DELETE FROM runs WHERE script = ? AND id NOT IN (
         SELECT id FROM runs WHERE script = ? ORDER BY started_at DESC LIMIT ?)`,
      [script, script, keep],
    );
  }

  /** A script's file moved: its runs and schedule go with it. */
  renameScript(from: string, to: string) {
    this.db.run("UPDATE runs SET script = ? WHERE script = ?", [to, from]);
    this.db.run("UPDATE OR REPLACE schedules SET script = ? WHERE script = ?", [to, from]);
  }

  schedules(): ScheduleRow[] {
    return (this.db.query("SELECT * FROM schedules").all() as any[]).map((r) => ({
      script: r.script,
      every: r.every,
      params: JSON.parse(r.params),
      enabled: !!r.enabled,
      nextRun: r.next_run,
      lastRunId: r.last_run_id,
    }));
  }

  saveSchedule(s: ScheduleRow) {
    this.db.run(
      `INSERT INTO schedules (script, every, params, enabled, next_run, last_run_id) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(script) DO UPDATE SET every = excluded.every, params = excluded.params,
         enabled = excluded.enabled, next_run = excluded.next_run, last_run_id = excluded.last_run_id`,
      [s.script, s.every, JSON.stringify(s.params), s.enabled ? 1 : 0, s.nextRun, s.lastRunId],
    );
  }

  devices(): DeviceRow[] {
    return this.db.query("SELECT id, name, key_hash AS keyHash, added_at AS addedAt, seen_at AS seenAt FROM devices ORDER BY added_at").all() as DeviceRow[];
  }

  addDevice(d: DeviceRow) {
    this.db.run("INSERT INTO devices (id, name, key_hash, added_at, seen_at) VALUES (?, ?, ?, ?, ?)", [d.id, d.name, d.keyHash, d.addedAt, d.seenAt]);
  }

  sawDevice(id: string, at: number) {
    this.db.run("UPDATE devices SET seen_at = ? WHERE id = ?", [at, id]);
  }

  removeDevice(id: string) {
    this.db.run("DELETE FROM devices WHERE id = ?", [id]);
  }

  cachedMeta(path: string, stamp: string): { meta: unknown } | null {
    const row = this.db.query("SELECT stamp, meta FROM meta_cache WHERE path = ?").get(path) as any;
    if (!row || row.stamp !== stamp) return null;
    return { meta: row.meta ? JSON.parse(row.meta) : null };
  }

  cacheMeta(path: string, stamp: string, meta: unknown) {
    this.db.run(
      "INSERT INTO meta_cache (path, stamp, meta) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET stamp = excluded.stamp, meta = excluded.meta",
      [path, stamp, JSON.stringify(meta)],
    );
  }
}

function toSummary(r: any): RunSummary {
  return {
    id: r.id,
    script: r.script,
    params: JSON.parse(r.params),
    source: r.source,
    status: r.status,
    exitCode: r.exit_code,
    error: r.error,
    startedAt: r.started_at,
    endedAt: r.ended_at,
  };
}
