import { useEffect, useRef, useState } from "react";
import { isTauri, type RunDetail, type State } from "./api";
import { friendlyError, plainError } from "./Output";
import { agentOf, isLive } from "./fmt";

type TrayState = "idle" | "running" | "waiting" | "failed" | "done";

/** The window is in front: the person sees what happens, so no notification is needed. */
const watching = () => document.hasFocus() && !document.hidden;

/** A finished run in one line: what it showed or printed last, or how long it took. */
function summary(r: RunDetail) {
  for (let i = r.events.length - 1; i >= 0; i--) {
    const e = r.events[i]! as any;
    const text =
      e.t === "show"
        ? (e.item?.text ?? e.item?.markdown ?? (e.item?.rows ? `${e.item.rows.length} rows` : ""))
        : e.t === "out"
          ? e.text
          : "";
    const line = String(text).replace(/[#*_`>]/g, "").split("\n").map((l: string) => l.trim()).filter(Boolean).pop();
    if (line) return line.slice(0, 140);
  }
  return "Done.";
}

function failure(r: RunDetail) {
  const err = r.events.filter((e) => e.t === "err").map((e) => (e as { text: string }).text).join("");
  const first = err.split("\n").find((l) => l.trim() && !/^\s+at\s/.test(l)) ?? r.error ?? "";
  return first ? (friendlyError(first) ?? plainError(first)).slice(0, 140) : "Something went wrong while it ran.";
}

async function notify(title: string, body: string) {
  try {
    const n = await import("@tauri-apps/plugin-notification");
    if (!(await n.isPermissionGranted()) && (await n.requestPermission()) !== "granted") return;
    n.sendNotification({ title, body });
  } catch {}
}

/**
 * Feedback while the window isn't in front (a run from the tray, a schedule, an agent):
 * a dot on the tray icon (running, needs you, failed, just finished) and a notification when
 * a run needs an answer, fails, or finishes one the person started. Scheduled runs that go
 * fine stay quiet.
 */
export function useRunFeedback(state: State | null, runs: Record<string, RunDetail>, needsCount: number) {
  const before = useRef<Record<string, string>>({});
  // Failures and successes seen only from the tray; cleared when the window comes to front.
  const [unseenFailed, setUnseenFailed] = useState(0);
  const [justDone, setJustDone] = useState(false);
  const name = (id: string) => (id === "@chat" ? "The assistant" : (state?.scripts.find((s) => s.id === id)?.name ?? "A script"));

  useEffect(() => {
    const prev = before.current;
    const next: Record<string, string> = {};
    for (const r of Object.values(runs)) {
      next[r.id] = r.status;
      const was = prev[r.id];
      if (!was || was === r.status) continue;
      const away = !watching();
      const who = r.source === "agent" ? agentOf(r) : "";
      if (r.status === "waiting") {
        if (away) notify(`${name(r.script)} needs your answer`, String((r.pendingAsk?.request as any)?.message ?? "Open Yenae Script to answer."));
      } else if (isLive({ status: was as RunDetail["status"] }) && r.status === "failed") {
        if (away) {
          setUnseenFailed((n) => n + 1);
          notify(who ? `${who} couldn't finish changing ${name(r.script)}` : `${name(r.script)} failed`, failure(r));
        }
      } else if (isLive({ status: was as RunDetail["status"] }) && r.status === "ok") {
        // Ones the person started (from the tray, or a change by an agent); schedules stay quiet.
        if (away && (r.source === "manual" || r.source === "agent")) {
          setJustDone(true);
          notify(who ? `${who} changed ${name(r.script)}` : `${name(r.script)} finished`, summary(r));
        }
      }
    }
    before.current = next;
  }, [runs]);

  // Green for a moment after a success.
  useEffect(() => {
    if (!justDone) return;
    const t = setTimeout(() => setJustDone(false), 8000);
    return () => clearTimeout(t);
  }, [justDone]);

  // Coming to the window counts as having seen what happened.
  useEffect(() => {
    const seen = () => watching() && (setUnseenFailed(0), setJustDone(false));
    window.addEventListener("focus", seen);
    document.addEventListener("visibilitychange", seen);
    return () => {
      window.removeEventListener("focus", seen);
      document.removeEventListener("visibilitychange", seen);
    };
  }, []);

  const live = Object.values(runs).filter(isLive);
  const waiting = live.filter((r) => r.status === "waiting").length;
  const running = live.filter((r) => r.status === "running");
  const failed = Math.max(unseenFailed, needsCount - waiting);
  const tray: [TrayState, string] =
    waiting > 0
      ? ["waiting", waiting === 1 ? "1 needs your answer" : `${waiting} need your answer`]
      : failed > 0
        ? ["failed", failed === 1 ? "1 failed" : `${failed} failed`]
        : running.length > 0
          ? ["running", running.length === 1 ? `running ${name(running[0]!.script)}` : `${running.length} running`]
          : justDone
            ? ["done", "done"]
            : ["idle", ""];

  const key = tray.join("|");
  useEffect(() => {
    if (!isTauri()) return;
    import("@tauri-apps/api/core").then(({ invoke }) => invoke("set_tray_state", { state: tray[0], tip: tray[1] })).catch(() => {});
  }, [key]);
  return tray;
}
