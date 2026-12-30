import { useEffect, useRef, useState } from "react";
import { ChevronRight, CircleAlert, FileDiff, RotateCw, Terminal, Wrench } from "lucide-react";
import { usePick } from "./AgentPicker";
import type { Api, Harness, RunDetail, RunEvent, RunSummary } from "./api";
import { AskCard, Show, plainError } from "./Output";
import { fmtDur, isLive } from "./fmt";

/**
 * What an agent did, as a conversation (the way AI chat apps show it): its messages, each
 * step as a compact row whose details (a change, a command's output) fold open, questions
 * as cards to answer, and a clear line when it stops on an error.
 */
type Part =
  | { kind: "text"; markdown: string }
  | { kind: "step"; text: string; detail: string[] }
  | { kind: "ask"; id: number; request: any; answer?: unknown }
  | { kind: "error"; text: string }
  /** What the person told it while it worked. */
  | { kind: "you"; text: string };

function parts(events: RunEvent[]): Part[] {
  const out: Part[] = [];
  const answers = new Map<number, unknown>();
  for (const e of events) if (e.t === "answer") answers.set(e.id, e.value);
  for (const e of events) {
    const last = out[out.length - 1];
    if (e.t === "show" && (e.item as any)?.kind === "markdown") out.push({ kind: "text", markdown: (e.item as any).markdown });
    else if (e.t === "sys") {
      // "Claude is working on it…" and "Done in 3 s" are said elsewhere.
      if (/is working on it…$|^Done in |^Stopped|^Failed/.test(e.text)) continue;
      out.push({ kind: "step", text: e.text, detail: [] });
    } else if (e.t === "out") {
      if (last?.kind === "step") last.detail.push(e.text.replace(/\n$/, ""));
      else out.push({ kind: "step", text: "Output", detail: [e.text.replace(/\n$/, "")] });
    } else if (e.t === "you") out.push({ kind: "you", text: e.text });
    else if (e.t === "ask") out.push({ kind: "ask", id: e.id, request: e.request, answer: answers.get(e.id) });
    else if (e.t === "err" && e.text.trim()) {
      // Some agents also say their error as a message: once is enough.
      if (last?.kind === "text" && last.markdown.trim() === e.text.trim()) out.pop();
      if (last?.kind === "error") last.text += "\n" + e.text.trim();
      else out.push({ kind: "error", text: e.text.trim() });
    }
  }
  return out;
}

function StepIcon({ text }: { text: string }) {
  if (/^(Editing|Writing)/.test(text)) return <FileDiff size={14} aria-hidden />;
  if (text.startsWith("Running")) return <Terminal size={14} aria-hidden />;
  return <Wrench size={14} aria-hidden />;
}

function Step({ part }: { part: Extract<Part, { kind: "step" }> }) {
  const [open, setOpen] = useState(false);
  const has = part.detail.length > 0;
  const diff = has && part.detail.every((d) => d.split("\n").every((l) => l === "…" || l.startsWith("- ") || l.startsWith("+ ")));
  return (
    <div className="tr-step">
      <button type="button" className="tr-step-row" aria-expanded={has ? open : undefined} disabled={!has} onClick={() => setOpen(!open)}>
        <StepIcon text={part.text} />
        <span className="grow">{part.text}</span>
        {has && <ChevronRight size={14} className={`tr-chev ${open ? "open" : ""}`} aria-hidden />}
      </button>
      {open && (
        <pre className={`log tr-detail ${diff ? "diff" : ""}`}>
          {diff
            ? part.detail.join("\n").split("\n").map((l, i) => (
                <div key={i} className={l.startsWith("+ ") ? "add" : l.startsWith("- ") ? "del" : ""}>
                  {l}
                </div>
              ))
            : part.detail.join("\n")}
        </pre>
      )}
    </div>
  );
}

/** What went wrong in one line; the rest (often a long log) folds away. */
function ErrorPart({ text }: { text: string }) {
  const [first, ...rest] = text.split("\n").filter((l) => l.trim());
  return (
    <div className="tr-error">
      <div className="row">
        <CircleAlert size={15} aria-hidden /> <span className="grow">{plainError(first ?? "")}</span>
      </div>
      {rest.length > 0 && (
        <details className="tech">
          <summary>Technical details</summary>
          <pre className="log">{rest.join("\n")}</pre>
        </details>
      )}
    </div>
  );
}

/** How many of the latest steps show while the agent works; the rest fold away. */
const RECENT = 3;

export function Transcript({ run, onAnswer }: { run: RunDetail; onAnswer: (id: number, value: unknown) => void }) {
  const [open, setOpen] = useState(false);
  const list = parts(run.events);
  const live = isLive(run);
  // Open questions and what the person said never fold away.
  const pending = (p: Part) => p.kind === "you" || (p.kind === "ask" && p.answer === undefined && run.pendingAsk?.id === p.id);

  // While it works: only its latest steps. Once done: just its reply (and any error), with
  // everything it did folded into one row.
  let shown: Part[];
  let folded: Part[];
  if (live) {
    const cut = Math.max(0, list.length - RECENT);
    folded = list.slice(0, cut).filter((p) => !pending(p));
    shown = [...list.slice(0, cut).filter(pending), ...list.slice(cut)];
  } else {
    const last = list.length - 1 - [...list].reverse().findIndex((p) => p.kind === "text");
    const reply = last < list.length && list.slice(last + 1).every((p) => p.kind !== "step") ? last : -1;
    const keep = (p: Part, i: number) => i === reply || p.kind === "error" || p.kind === "you";
    shown = list.filter(keep);
    folded = list.filter((p, i) => !keep(p, i));
  }
  const steps = folded.filter((p) => p.kind === "step").length;

  const render = (p: Part, i: number) =>
    p.kind === "text" ? (
      <div key={i} className="tr-text">
        <Show item={{ kind: "markdown", markdown: p.markdown }} />
      </div>
    ) : p.kind === "step" ? (
      <Step key={i} part={p} />
    ) : p.kind === "you" ? (
      <div key={i} className="chat-you">
        {p.text}
      </div>
    ) : p.kind === "ask" ? (
      pending(p) ? (
        <AskCard key={i} req={p.request} onAnswer={(v) => onAnswer(p.id, v)} />
      ) : (
        <div key={i} className="asked">
          {p.request?.message} <b>{p.answer === undefined ? "(not answered)" : String(p.answer)}</b>
        </div>
      )
    ) : (
      <ErrorPart key={i} text={p.text} />
    );

  return (
    <div className="transcript">
      {folded.length > 0 && (
        <>
          <button type="button" className="tr-fold small" aria-expanded={open} onClick={() => setOpen(!open)}>
            <ChevronRight size={14} className={`tr-chev ${open ? "open" : ""}`} aria-hidden />
            {live ? (steps === 1 ? "1 earlier step" : `${steps || folded.length} earlier steps`) : `Worked for ${fmtDur(Math.max(0, (run.endedAt ?? run.startedAt) - run.startedAt))}`}
          </button>
          {open && <div className="tr-folded">{folded.map(render)}</div>}
        </>
      )}
      {shown.map((p, i) => render(p, i + 1000))}
      {/* It ended with the app, so there was no time to say why in its output. */}
      {!live && run.error && !list.some((p) => p.kind === "error") && <ErrorPart text={run.error} />}
      {live && (
        <div className="tr-working muted small" role="status">
          <span className="tr-dots" aria-hidden>
            <i />
            <i />
            <i />
          </span>
          {run.stopping ? "Stopping" : run.status === "waiting" ? "Waiting for your answer" : "Working"}
        </div>
      )}
    </div>
  );
}

/** Under work that failed or was stopped: goes on from there, with the agent picked below. */
function Continue({ api, run, harnesses, onError }: { api: Api; run: RunSummary; harnesses: Harness[]; onError: (message: string) => void }) {
  const { pick } = usePick(harnesses);
  const [busy, setBusy] = useState(false);
  if (!pick) return null;
  return (
    <div className="row wrap after-run">
      <button
        className="tint"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          api.continueAgent(run.id, pick).catch((e) => {
            onError(e.message);
            setBusy(false);
          });
        }}
      >
        <RotateCw size={14} aria-hidden /> {run.status === "failed" ? "Try again" : "Continue"}
      </button>
      <span className="muted small">{run.status === "failed" ? "" : "Stopped. "}Picks up where it left off.</span>
    </div>
  );
}

/**
 * A conversation with the agent: each message you sent, then what it did and said. Follows
 * the newest reply as it grows, unless you scrolled up to read.
 */
export function Thread({
  api,
  turns,
  runs,
  setRuns,
  harnesses,
  onError,
}: {
  api: Api;
  /** The runs that make up the conversation, oldest first. */
  turns: (RunSummary | RunDetail)[];
  runs: Record<string, RunDetail>;
  setRuns: React.Dispatch<React.SetStateAction<Record<string, RunDetail>>>;
  harnesses: Harness[];
  onError: (message: string) => void;
}) {
  const end = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const shown = turns.map((t) => runs[t.id] ?? t);

  // Load a finished message's details when they aren't in memory yet.
  useEffect(() => {
    for (const t of shown)
      if (!("events" in t) || ((t as RunDetail).events.length === 0 && !isLive(t)))
        api
          .getRun(t.id)
          .then((r) => setRuns((p) => (p[r.id] && p[r.id]!.events.length > r.events.length ? p : { ...p, [r.id]: r })))
          .catch(() => {});
  }, [shown.map((t) => t.id).join()]);

  // Keep the newest message in view as the thread grows (loading, streaming), unless the
  // person scrolled up to read.
  useEffect(() => {
    const scroller = end.current?.closest(".panel-body");
    const thread = end.current?.parentElement;
    if (!scroller || !thread) return;
    const atEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
    // Only the person scrolling stops it following (not the thread growing under them).
    const byHand = () => requestAnimationFrame(() => (following.current = atEnd()));
    const onScroll = () => atEnd() && (following.current = true);
    const follow = () => following.current && scroller.scrollTo({ top: scroller.scrollHeight });
    scroller.addEventListener("scroll", onScroll, { passive: true });
    for (const e of ["wheel", "touchmove", "keydown"]) scroller.addEventListener(e, byHand, { passive: true });
    const ro = new ResizeObserver(follow);
    ro.observe(thread);
    follow();
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      for (const e of ["wheel", "touchmove", "keydown"]) scroller.removeEventListener(e, byHand);
      ro.disconnect();
    };
  }, []);

  return (
    <div className="thread">
      {shown.map((t, i) => (
        <div key={t.id} className="chat-turn">
          {/* Carrying on with the turn above isn't a new message. */}
          {!(i > 0 && t.params.continues === shown[i - 1]!.id) && <div className="chat-you">{String(t.params.task ?? "")}</div>}
          {"events" in t ? <Transcript run={t as RunDetail} onAnswer={(id, v) => api.answer(t.id, id, v).catch((e) => onError(e.message))} /> : <p className="muted small">Loading…</p>}
          {i === shown.length - 1 && (t.status === "failed" || t.status === "stopped") && <Continue api={api} run={t} harnesses={harnesses} onError={onError} />}
        </div>
      ))}
      <div ref={end} />
    </div>
  );
}
