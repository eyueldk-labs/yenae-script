import { useEffect, useState } from "react";
import { ChevronLeft, MessageSquarePlus, Sparkles, X } from "lucide-react";
import type { Api, Harness, RunDetail, RunSummary } from "./api";
import { Thread } from "./Transcript";
import { isLive } from "./fmt";

/** The chat's runs are recorded under this script id (it's no script). */
export const CHAT = "@chat";

const IDEAS = ["Which of my scripts failed this week?", "Run Disk usage on my Downloads folder", "Make a script that empties my Downloads folder every Friday"];

/** The conversation a chat message belongs to (its first message's id). */
export const conversationOf = (r: RunSummary) => String(r.params.conversation ?? r.id);

/** The chat's reply being written, if any. */
export const workingChat = (runs: Record<string, RunDetail>) =>
  Object.values(runs)
    .filter((r) => r.script === CHAT && isLive(r))
    .sort((a, b) => b.startedAt - a.startedAt)[0];

/** Opens the chat on the right, from the corner where its prompt will be. It says when the agent is working. */
export function AskButton({ runs, onOpen }: { runs: Record<string, RunDetail>; onOpen: () => void }) {
  const working = workingChat(runs);
  return (
    <button className={`ai-btn ${working?.status ?? ""}`} onClick={onOpen}>
      {working ? <span className={`dot ${working.status}`} aria-hidden /> : <Sparkles size={17} aria-hidden />}
      {!working ? "Ask AI" : working.status === "waiting" ? "AI needs an answer" : "AI is working…"}
    </button>
  );
}

/**
 * A conversation with your agent about all your scripts: it can run, schedule, change or write
 * them. Each message is one agent run. The prompt is below it, in Side.
 */
export function Chat({
  api,
  runs,
  setRuns,
  harnesses,
  conversation,
  onNew,
  onIdea,
  onClose,
}: {
  api: Api;
  runs: Record<string, RunDetail>;
  setRuns: React.Dispatch<React.SetStateAction<Record<string, RunDetail>>>;
  harnesses: Harness[];
  /** The conversation shown (null: a new one). */
  conversation: string | null;
  onNew: () => void;
  onIdea: (text: string) => void;
  onClose: () => void;
}) {
  const [history, setHistory] = useState<RunSummary[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const working = workingChat(runs);
  const live = Object.values(runs).filter((r) => r.script === CHAT);
  // This conversation's messages, oldest first, live copies where there are some.
  const turns = [...live, ...(history ?? []).filter((h) => !live.some((l) => l.id === h.id))].filter((r) => conversationOf(r) === conversation).sort((a, b) => a.startedAt - b.startedAt);

  // A reply ending refreshes the list of messages.
  useEffect(() => {
    if (!working) api.runs(CHAT).then(setHistory).catch(() => {});
  }, [working?.id]);

  return (
    <div className="side-view">
      <header className="panel-head">
        <button className="ib back-btn" onClick={onClose} aria-label="Back to scripts">
          <ChevronLeft size={18} aria-hidden />
          Scripts
        </button>
        <div className="panel-title chat-title">
          <Sparkles size={20} className="chat-mark" aria-hidden />
          <h2 className="grow">Ask AI</h2>
          {conversation && (
            <button className="small-btn" onClick={onNew}>
              <MessageSquarePlus size={15} aria-hidden /> New chat
            </button>
          )}
          <button className="ib close-btn" title="Close (Esc)" aria-label="Close" onClick={onClose}>
            <X size={17} aria-hidden />
          </button>
        </div>
      </header>
      <div className="panel-body chat-body">
        {(!conversation || (history && !turns.length)) && (
          <div className="chat-empty muted">
            <p>Run, schedule, change or make scripts by asking. Try:</p>
            {IDEAS.map((s) => (
              <button key={s} className="chat-suggest" onClick={() => onIdea(s)}>
                {s}
              </button>
            ))}
          </div>
        )}
        <Thread key={conversation ?? "new"} api={api} turns={turns} runs={runs} setRuns={setRuns} harnesses={harnesses} onError={setErr} />
        {err && (
          <div className="msg bad" role="alert">
            {err}
          </div>
        )}
      </div>
    </div>
  );
}
