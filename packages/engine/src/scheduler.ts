import { Cron } from "croner";
import type { ScheduleRow, Store } from "./db";
import { parseEvery } from "./paths";

/** A schedule's `every` is an interval ("10m") or a cron ("0 9 * * 1-5", "@daily"). */
const isCron = (every: string) => /^@|\S\s+\S+\s+\S/.test(every.trim());

/** When a schedule runs next after `from`, in the computer's own time zone. Throws, in plain words, when it can't be read. */
export function nextTime(every: string, from: number): number {
  if (!isCron(every)) return from + parseEvery(every);
  let next: Date | null;
  try {
    next = new Cron(every.trim(), { mode: "5-part", paused: true }).nextRun(new Date(from));
  } catch {
    throw new Error(`Can't read cron "${every}". Use five parts: minute, hour, day, month, weekday. E.g. 0 9 * * 1-5.`);
  }
  if (!next) throw new Error(`The cron "${every}" never comes up.`);
  return next.getTime();
}

/**
 * Runs enabled schedules while the app is open. A run that is still going when the
 * next one is due is skipped. Runs missed while the app was closed become one run when it opens.
 */
export class Scheduler {
  private timer: Timer | undefined;

  constructor(
    private store: Store,
    private trigger: (s: ScheduleRow) => Promise<string | null>,
  ) {}

  private stopped = false;

  start() {
    this.stopped = false;
    // Missed runs aren't made up: anything overdue runs once, now.
    this.timer = setInterval(() => this.tick(), 5000);
    this.tick();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  set(script: string, every: string, params: Record<string, unknown>, enabled: boolean): ScheduleRow {
    // Turning off always works, even when `every` can't be read.
    const next = enabled ? nextTime(every, Date.now()) : null;
    const prev = this.store.schedules().find((s) => s.script === script);
    const wasOn = prev?.enabled && prev.every === every;
    const row: ScheduleRow = {
      script,
      every,
      params,
      enabled,
      // Turning an interval on runs it now, a cron waits for its time; changing nothing keeps its slot.
      nextRun: enabled ? (wasOn ? prev!.nextRun : isCron(every) ? next : Date.now()) : null,
      lastRunId: prev?.lastRunId ?? null,
    };
    if (enabled && row.nextRun === null) row.nextRun = next;
    this.store.saveSchedule(row);
    if (enabled) queueMicrotask(() => this.tick());
    return row;
  }

  private busy = false;
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = Date.now();
      for (const s of this.store.schedules()) {
        if (!s.enabled || s.nextRun === null || s.nextRun > now) continue;
        let next: number;
        try {
          next = nextTime(s.every, now);
        } catch {
          continue;
        }
        const runId = await this.trigger(s).catch(() => null);
        // An update came in between: the slot is still due, for the next engine.
        if (this.stopped && !runId) return;
        this.store.saveSchedule({ ...s, nextRun: next, lastRunId: runId ?? s.lastRunId });
      }
    } finally {
      this.busy = false;
    }
  }
}
