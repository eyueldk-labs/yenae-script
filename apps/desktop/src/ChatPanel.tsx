import { useEffect, useRef, useState } from "react";
import { ArrowUp, ChevronLeft, MessageSquarePlus, X } from "lucide-react";
import type { Api, RunDetail, RunSummary, State } from "./api";
import { Transcript } from "./Transcript";
import { preferredHarness } from "./Dialogs";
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
  const agent = preferredHarness(state.harnesses);
  const [history, setHistory] = useState<RunSummary[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const body = useRef<HTMLDivElement>(null);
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

  // Load a finished message's output when it isn't in memory yet.
  useEffect(() => {
    for (const t of turns)
      if (!("events" in t) || ((t as RunDetail).events.length === 0 && !isLive(t)))
        api
          .getRun(t.id)
          .then((r) => setRuns((p) => (p[r.id] && p[r.id]!.events.length > r.events.length ? p : { ...p, [r.id]: r })))
          .catch(() => {});
  }, [turns.map((t) => t.id).join()]);

  // A reply ending refreshes the list of messages.
  const workingKey = turns.filter(isLive).map((t) => t.id).join();
  useEffect(() => {
    if (!workingKey) load();
  }, [workingKey]);

  // Follow the conversation as it grows.
  useEffect(() => {
    body.current?.scrollTo({ top: body.current.scrollHeight });
  }, [turns.length, turns[turns.length - 1] && "events" in turns[turns.length - 1]! ? (turns[turns.length - 1] as RunDetail).events.length : 0]);

  const send = async () => {
    const message = text.trim();
    // One message at a time: the next continues the agent's session once this one is done.
    if (!message || busy || working || !agent) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api.chat(agent.id, message, conversation ?? undefined);
      setText("");
      if (input.current) input.current.style.height = "auto";
      onConversation(r.conversation);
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
        <p className="desc">{agent ? `${agent.short} can run, schedule, change and write your scripts.` : "Install Claude Code, Codex, Gemini CLI or OpenCode to use the assistant."}</p>
      </header>

      <div className="panel-body chat-body" ref={body}>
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
        {turns.map((t) => (
          <div key={t.id} className="chat-turn">
            <div className="chat-you">{String(t.params.task ?? "")}</div>
            {"events" in t ? (
              <Transcript run={t as RunDetail} onAnswer={(id, v) => api.answer(t.id, id, v).catch((e) => setErr(e.message))} />
            ) : (
              <p className="muted small">Loading…</p>
            )}
            {isLive(t) && (
              <button className="stop small-btn" onClick={() => api.stop(t.id).catch(() => {})}>
                Stop
              </button>
            )}
          </div>
        ))}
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
            placeholder={working ? `${agent.short} is working…` : `Ask ${agent.short} to do something…`}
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
          <button className="primary send-btn" type="submit" disabled={!text.trim() || busy || working} aria-label="Send" title="Send (Enter)">
            <ArrowUp size={17} />
          </button>
        </form>
      )}
    </aside>
  );
}
