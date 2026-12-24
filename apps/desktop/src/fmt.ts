import cronstrue from "cronstrue";
import type { ParamSpec, RunStatus, RunSummary } from "./api";
import { fmtValue, labelOf } from "./Form";

export const STATUS: Record<RunStatus, string> = {
  running: "Running",
  waiting: "Needs your answer",
  ok: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

export const isLive = (r: Pick<RunSummary, "status">) => r.status === "running" || r.status === "waiting";

/** "Ctrl" or "⌘", for shortcut hints (shown only in tooltips). */
export const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";

export function fmtTime(t: number) {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleString([], { dateStyle: "short", timeStyle: "short" });
}

/** A time in the future: "now", "in 40 s", "in 4 min", "at 14:30". */
export function fmtWhen(t: number) {
  const s = Math.round((t - Date.now()) / 1000);
  if (s <= 5) return "now";
  if (s < 60) return `in ${s} s`;
  if (s < 3600) return `in ${Math.round(s / 60)} min`;
  const d = new Date(t);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return `at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  return `${d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })} at ${time}`;
}

/** A time in the past: "just now", "4 min ago", "2 h ago", or the date. */
export function fmtAgo(t: number) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 30) return "just now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString([], { day: "numeric", month: "short" });
}

export function fmtDur(ms: number) {
  return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;
}

/** A run's values as the form labels them: "Name world · Times 3". */
export function fmtParams(p: Record<string, unknown>, specs: Record<string, ParamSpec> = {}) {
  return Object.entries(p)
    .map(([k, v]) => `${specs[k] ? labelOf(k, specs[k]!) : k} ${fmtValue(specs[k], v)}`)
    .join(" · ");
}

/** A script's last run in a few words: "Failed 2 min ago", "Waiting for you". */
export function lastLabel(r: RunSummary) {
  if (r.status === "waiting") return "Needs your answer";
  if (r.status === "running") return "Running now";
  return `${STATUS[r.status]} ${fmtAgo(r.endedAt ?? r.startedAt)}`;
}

export const SOURCE: Record<RunSummary["source"], string> = { manual: "", schedule: "scheduled", mcp: "run by an assistant", agent: "", startup: "at startup", always: "always on" };

/** An AI agent at work on a script ("Claude"), or null for an ordinary run. */
export const agentOf = (r: Pick<RunSummary, "source" | "params">) => (r.source === "agent" ? String(r.params.agent ?? "AI") : null);

const HOUR12 = new Intl.DateTimeFormat([], { hour: "numeric" }).resolvedOptions().hour12;

/** A five-part cron in words, to follow "runs": "at 9:00 AM on weekdays". Null when it isn't a cron. */
export function fmtCron(cron: string): string | null {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5 && !cron.trim().startsWith("@")) return null;
  try {
    const text = cronstrue
      .toString(cron.trim(), { use24HourTimeFormat: !HOUR12, trimHoursLeadingZero: true })
      .replace(", Monday through Friday", " on weekdays")
      .replace(", only on ", " on ");
    // "At 9:00 AM" alone means every day: say so.
    const daily = /^At [\d:]+( [AP]M)?( and [\d:]+( [AP]M)?)?$/.test(text);
    return text[0]!.toLowerCase() + text.slice(1) + (daily ? " every day" : "");
  } catch {
    return null;
  }
}

/** A schedule in words, to follow "runs": "every 10 minutes", "at 9:00 AM on weekdays". */
export function fmtEvery(every: string) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|hr|d|day)?s?\s*$/i.exec(every);
  if (!m) return fmtCron(every) ?? every;
  const n = Number(m[1]);
  const unit = { s: "second", m: "minute", h: "hour", d: "day" }[(m[2] ?? "m").toLowerCase()[0] as "s" | "m" | "h" | "d"];
  return n === 1 ? `every ${unit}` : `every ${n} ${unit}s`;
}

/** The same for tight places like cards: "10 min", "hourly", "9:00 AM on weekdays". */
export function fmtEveryShort(every: string) {
  const long = fmtEvery(every);
  const one: Record<string, string> = { "every second": "every sec", "every minute": "every min", "every hour": "hourly", "every day": "daily" };
  return one[long] ?? long.replace(/^(every|at) (?=\d)/, "").replace(/\bminutes?/, "min").replace(/\bseconds?/, "sec").replace(/\bhours?/, "h");
}
