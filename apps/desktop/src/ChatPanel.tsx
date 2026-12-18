import { useEffect, useRef, useState } from "react";
import { ArrowUp, ChevronLeft, MessageSquarePlus, Square, X } from "lucide-react";
import type { Api, RunDetail, RunSummary, State } from "./api";
import { Thread } from "./Transcript";
import { AgentPicker, usePick } from "./AgentPicker";
import { isLive } from "./fmt";

/** The chat's runs are recorded under this script id (it's no script). */
export const CHAT = "@chat";

/**
 * Ask your agent to do things in Yenae Script ("run the backup every night", "make a script
 * that…"): it works in the scripts folder with the app's own tools. One conversation at a
 * time; each message is one agent run, shown with its steps and reply.
 */
export function ChatPanel({
  api,
  state,
  runs,
  setRuns,
  conversation,
  onConversation,
  onClose,
}: {
  api: Api;
  state: State;
  runs: Record<string, RunDetail>;
  setRuns: React.Dispatch<React.SetStateAction<Record<string, RunDetail>>>;
  /** The conversation shown (null: a new one). */
  conversation: string | null;
  onConversation: (id: string | null) => void;
  onClose: () => void;
}) {
  const { pick, harness: agent } = usePick(state.harnesses);
  const [history, setHistory] = useState<RunSummary[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  const load = () => api.runs(CHAT).then(setHistory).catch(() => {});
  useEffect(() => {
    load();
    input.current?.focus();
  }, []);

  // This conversation's messages, oldest first, live copies where there are some.
  const live = Object.values(runs).filter((r) => r.script === CHAT);
  const all = [...live, ...history.filter((h) => !live.some((l) => l.id === h.id))];
  const turns = all
    .filter((r) => conversation && (r.params.conversation === conversation || r.id === conversation))
    .map((r) => runs[r.id] ?? r)
    .sort((a, b) => a.startedAt - b.startedAt);
  const working = turns.some(isLive);

  // A reply ending refreshes the list of messages.
  const workingKey = turns.filter(isLive).map((t) => t.id).join();
  useEffect(() => {
    if (!workingKey) load();
  }, [workingKey]);

  const send = async () => {
    const message = text.trim();
    if (!message || busy || !pick) return;
    setBusy(true);
    setErr(null);
    try {
      // While it works, a message goes to it straight away (to steer it); otherwise it starts the next reply.
      const liveTurn = turns.find(isLive);
      if (liveTurn) await api.say(liveTurn.id, message);
      else onConversation((await api.chat(pick, message, conversation ?? undefined)).conversation);
      setText("");
      if (input.current) input.current.style.height = "auto";
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="panel chat-panel" aria-label="Assistant">
      <header className="panel-head">
        <button className="ib back-btn" onClick={onClose} aria-label="Back to scripts">
          <ChevronLeft size={18} />
          Scripts
        </button>
        <div className="panel-title">
          <h2 className="grow">Assistant</h2>
          <button className="ib" title="New conversation" aria-label="New conversation" onClick={() => onConversation(null)} disabled={!conversation}>
            <MessageSquarePlus size={17} />
          </button>
          <button className="ib close-btn" title="Close (Esc)" aria-label="Close" onClick={onClose}>
            <X size={17} />
          </button>
        </div>
        <p className="desc">{agent ? `${agent.short} can run, schedule, change and write your scripts.` : "Install an AI coding agent such as Claude Code, Codex or Grok Build to use the assistant."}</p>
      </header>

      <div className="panel-body chat-body">
        {turns.length === 0 && agent && (
          <div className="chat-empty muted">
            <p>Try:</p>
            {["Which of my scripts failed this week?", "Run Disk usage on my Downloads folder", "Make a script that empties my Downloads folder every Friday"].map((s) => (
              <button key={s} className="chat-suggest" onClick={() => (setText(s), input.current?.focus())}>
                {s}
              </button>
            ))}
          </div>
        )}
        <Thread api={api} turns={turns} runs={runs} setRuns={setRuns} onError={setErr} />
        {err && (
          <div className="msg bad" role="alert">
            {err}
          </div>
        )}
      </div>

      {agent && (
        <form
          className="ask-bar"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <textarea
            ref={input}
            rows={1}
            value={text}
            aria-label={`Ask ${agent.short}`}
            placeholder={working ? `Tell ${agent.short} more while it works…` : `Ask ${agent.short} anything…`}
            onChange={(e) => {
              setText(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <AgentPicker api={api} harnesses={state.harnesses} up />
          {working && !text.trim() ? (
            <button className="send-btn stop-btn" type="button" aria-label="Stop" title="Stop" onClick={() => turns.filter(isLive).forEach((t) => api.stop(t.id).catch(() => {}))}>
              <Square size={13} fill="currentColor" />
            </button>
          ) : (
            <button className="primary send-btn" type="submit" disabled={!text.trim() || busy} aria-label="Send" title="Send (Enter)">
              <ArrowUp size={17} />
            </button>
          )}
        </form>
      )}
    </aside>
  );
}
