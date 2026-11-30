import { useState } from "react";
import { ChevronRight, CircleAlert, FileDiff, Terminal, Wrench } from "lucide-react";
import type { RunDetail, RunEvent } from "./api";
import { AskCard, Show, plainError } from "./Output";
import { isLive } from "./fmt";

/**
 * What an agent did, as a conversation (the way AI chat apps show it): its messages, each
 * step as a compact row whose details (a change, a command's output) fold open, questions
 * as cards to answer, and a clear line when it stops on an error.
 */
type Part =
  | { kind: "text"; markdown: string }
  | { kind: "step"; text: string; detail: string[] }
  | { kind: "ask"; id: number; request: any; answer?: unknown }
  | { kind: "error"; text: string };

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
    } else if (e.t === "ask") out.push({ kind: "ask", id: e.id, request: e.request, answer: answers.get(e.id) });
    else if (e.t === "err" && e.text.trim()) {
      if (last?.kind === "error") last.text += "\n" + e.text.trim();
      else out.push({ kind: "error", text: e.text.trim() });
    }
  }
  return out;
}

function StepIcon({ text }: { text: string }) {
  if (/^(Editing|Writing)/.test(text)) return <FileDiff size={14} aria-hidden />;
  if (/^Running/.test(text)) return <Terminal size={14} aria-hidden />;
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

export function Transcript({ run, onAnswer }: { run: RunDetail; onAnswer: (id: number, value: unknown) => void }) {
  const list = parts(run.events);
  const live = isLive(run);
  return (
    <div className="transcript">
      {list.map((p, i) =>
        p.kind === "text" ? (
          <div key={i} className="tr-text">
            <Show item={{ kind: "markdown", markdown: p.markdown }} />
          </div>
        ) : p.kind === "step" ? (
          <Step key={i} part={p} />
        ) : p.kind === "ask" ? (
          p.answer === undefined && run.pendingAsk?.id === p.id ? (
            <AskCard key={i} req={p.request} onAnswer={(v) => onAnswer(p.id, v)} />
          ) : (
            <div key={i} className="asked">
              {p.request?.message} <b>{p.answer === undefined ? "(not answered)" : String(p.answer)}</b>
            </div>
          )
        ) : (
          <ErrorPart key={i} text={p.text} />
        ),
      )}
      {live && (
        <div className="tr-working muted small" role="status">
          <span className="tr-dots" aria-hidden>
            <i />
            <i />
            <i />
          </span>
          {run.status === "waiting" ? "Waiting for your answer" : "Working"}
        </div>
      )}
    </div>
  );
}
