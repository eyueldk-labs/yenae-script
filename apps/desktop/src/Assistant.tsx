import { useEffect, useRef, useState } from "react";
import { ArrowUp, ChevronDown, MessageSquarePlus, MessageSquareText, Sparkles, Square } from "lucide-react";
import type { Api, RunDetail, RunSummary, State } from "./api";
import { Thread } from "./Transcript";
import { AgentPicker, usePick } from "./AgentPicker";
import { isLive } from "./fmt";

/** The chat's runs are recorded under this script id (it's no script). */
export const CHAT = "@chat";

const IDEAS = ["Which of my scripts failed this week?", "Run Disk usage on my Downloads folder", "Make a script that empties my Downloads folder every Friday"];

/**
 * The prompt at the bottom of the main area: ask your agent to run, schedule, change or write
 * scripts. The conversation opens right above it, so the scripts stay in view. Each message is
 * one agent run. Closed, the prompt starts a new conversation, or steers one still working.
 */
export function Assistant({
  api,
  state,
  runs,
  setRuns,
  conversation,
  onConversation,
  open,
  onOpen,
}: {
  api: Api;
  state: State;
  runs: Record<string, RunDetail>;
  setRuns: React.Dispatch<React.SetStateAction<Record<string, RunDetail>>>;
  /** The conversation shown when open (null: a new one). */
  conversation: string | null;
  onConversation: (id: string | null) => void;
  open: boolean;
  onOpen: (open: boolean) => void;
}) {
  const { pick, harness: agent } = usePick(state.harnesses);
  const [history, setHistory] = useState<RunSummary[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  const load = () => api.runs(CHAT).then(setHistory).catch(() => {});

  const live = Object.values(runs).filter((r) => r.script === CHAT);
  const working = live.filter(isLive).sort((a, b) => b.startedAt - a.startedAt)[0];
  // This conversation's messages, oldest first, live copies where there are some.
  const turns = [...live, ...history.filter((h) => !live.some((l) => l.id === h.id))]
    .filter((r) => conversation && (r.params.conversation === conversation || r.id === conversation))
    .sort((a, b) => a.startedAt - b.startedAt);
  // What a message or Stop goes to: the reply being written in the conversation shown, or any if none is.
  const target = open ? turns.find(isLive) : working;

  // A reply ending refreshes the list of messages.
  useEffect(() => {
    if (!working) load();
  }, [working?.id]);

  const resize = () => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  };
  useEffect(resize, [text]);

  const send = async () => {
    const message = text.trim();
    if (!message || busy || !pick) return;
    setBusy(true);
    setErr(null);
    try {
      // While it works, a message goes to it straight away (to steer it); otherwise it starts the next reply.
      if (target) {
        await api.say(target.id, message);
        if (!open) onConversation(String(target.params.conversation ?? target.id));
      } else onConversation((await api.chat(pick, message, open ? (conversation ?? undefined) : undefined)).conversation);
      setText("");
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
      onOpen(true);
    }
  };

  /** Closed: there is a conversation to go back to. */
  const last = !!working || turns.length > 0;
  const show = () => {
    if (working) onConversation(String(working.params.conversation ?? working.id));
    onOpen(true);
  };

  if (!agent) return null;
  const invite = matchMedia("(min-width: 480px)").matches ? `Ask ${agent.short} to run, schedule or make a script…` : `Ask ${agent.short} anything…`;
  return (
    <div className="assistant">
      {open && (
        <section className="chat-sheet" aria-label="Assistant">
          <header className="chat-head">
            <Sparkles size={16} className="chat-mark" aria-hidden />
            <h2 className="grow">Assistant</h2>
            <button className="small-btn" onClick={() => (onConversation(null), input.current?.focus())} disabled={!conversation}>
              <MessageSquarePlus size={15} aria-hidden /> New chat
            </button>
            <button className="ib" title="Close (Esc)" aria-label="Close the assistant" onClick={() => onOpen(false)}>
              <ChevronDown size={18} aria-hidden />
            </button>
          </header>
          <div className="panel-body chat-body">
            {turns.length === 0 && !err && (
              <div className="chat-empty muted">
                <p>Try:</p>
                {IDEAS.map((s) => (
                  <button key={s} className="chat-suggest" onClick={() => (setText(s), input.current?.focus())}>
                    {s}
                  </button>
                ))}
              </div>
            )}
            <Thread key={conversation ?? "new"} api={api} turns={turns} runs={runs} setRuns={setRuns} onError={setErr} />
            {err && (
              <div className="msg bad" role="alert">
                {err}
              </div>
            )}
          </div>
        </section>
      )}
      <form
        className="ask-bar prompt"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        {open ? (
          <span className="prompt-lead" aria-hidden>
            <Sparkles size={18} />
          </span>
        ) : (
          <button type="button" className={`prompt-lead ${last ? "has-chat" : ""}`} title={last ? "Show the conversation" : "What can I ask?"} aria-label={last ? "Show the conversation" : "What can I ask?"} onClick={show}>
            {working ? <span className={`dot ${working.status}`} aria-hidden /> : last ? <MessageSquareText size={18} aria-hidden /> : <Sparkles size={18} aria-hidden />}
          </button>
        )}
        <textarea
          ref={input}
          rows={1}
          value={text}
          aria-label={`Ask ${agent.short}`}
          placeholder={target ? `Tell ${agent.short} more…` : invite}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <AgentPicker api={api} harnesses={state.harnesses} up />
        {target && !text.trim() ? (
          <button className="send-btn stop-btn" type="button" aria-label="Stop" title="Stop" onClick={() => api.stop(target.id).catch((e) => setErr(e.message))}>
            <Square size={13} fill="currentColor" aria-hidden />
          </button>
        ) : (
          <button className="primary send-btn" type="submit" disabled={!text.trim() || busy} aria-label="Send" title="Send (Enter)">
            <ArrowUp size={17} aria-hidden />
          </button>
        )}
      </form>
    </div>
  );
}
