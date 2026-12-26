import { useEffect, useRef, useState } from "react";
import { ArrowUp, LoaderCircle, Square } from "lucide-react";
import type { Api, RunDetail, Script, State } from "./api";
import { AgentPicker, usePick } from "./AgentPicker";
import { AskInput } from "./AskInput";
import { CHAT, conversationOf } from "./Assistant";
import { hueOf } from "./icons";
import { agentOf, isLive } from "./fmt";
import { store } from "./store";

/** What the prompt is about: the open script, or everything (the chat). */
export type About = "script" | "all";

/**
 * The right side: a script or the chat, with the one prompt always at its bottom. With a script
 * open, the switch above the prompt says what it is about and shows that conversation.
 */
export function Side({
  api,
  state,
  runs,
  script,
  about,
  onAbout,
  conversation,
  onConversation,
  draft,
  onDraft,
  onAsked,
  children,
}: {
  api: Api;
  state: State;
  runs: Record<string, RunDetail>;
  script: Script | null;
  about: About;
  onAbout: (about: About) => void;
  conversation: string | null;
  onConversation: (id: string) => void;
  /** What is typed and not sent; kept while the side changes or closes. */
  draft: string;
  onDraft: (text: string) => void;
  /** A change to the script was asked for. */
  onAsked: () => void;
  children: React.ReactNode;
}) {
  const root = useRef<HTMLElement>(null);
  const { pick, harness: agent } = usePick(state.harnesses);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const subject = about === "script" ? script : null;
  useEffect(() => setErr(null), [subject?.id]);

  const live = Object.values(runs)
    .filter(isLive)
    .sort((a, b) => b.startedAt - a.startedAt);
  const changing = script && live.find((r) => r.script === script.id && agentOf(r));
  const chatting = live.find((r) => r.script === CHAT);
  // What a message or Stop goes to: the work already under way in the conversation shown.
  const target = subject ? changing : live.find((r) => r.script === CHAT && conversationOf(r) === conversation);

  // One that is stopping takes nothing more: a message starts anew once it has ended.
  const steering = target && !target.stopping;

  const send = async () => {
    const message = draft.trim();
    if (!message || busy || !pick) return;
    setBusy(true);
    setErr(null);
    try {
      // While it works, a message goes to it straight away (to steer it).
      if (steering) await api.say(target.id, message);
      else if (subject) await api.editWith(subject.id, pick, message);
      else onConversation((await api.chat(pick, message, conversation ?? undefined)).conversation);
      onDraft("");
      if (subject) onAsked();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  // Drag the left edge (or focus it and use the arrow keys) to make it wider or narrower.
  const [width, setWidth] = useState(() => store.get("panelWidth", 420));
  const clampW = (w: number) => Math.round(Math.max(340, Math.min(w, window.innerWidth - 360)));
  const resizeTo = (w: number) => {
    const c = clampW(w);
    setWidth(c);
    store.set("panelWidth", c);
  };
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = root.current?.getBoundingClientRect().width ?? width;
    const move = (m: PointerEvent) => setWidth(clampW(startW + startX - m.clientX));
    const up = (u: PointerEvent) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      resizeTo(startW + startX - u.clientX);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };

  const option = (value: About, label: string, at: RunDetail | null | undefined) => (
    <button
      type="button"
      className={about === value ? "on" : ""}
      aria-pressed={about === value}
      onClick={() => {
        onAbout(value);
        focusPrompt();
      }}
    >
      {at && <span className={`dot ${at.status}`} role="img" aria-label={at.status === "waiting" ? "Needs an answer" : "Working"} />}
      <span className="clip">{label}</span>
    </button>
  );

  return (
    <aside ref={root} className="panel" aria-label={subject ? subject.name : "Ask AI"} style={{ "--panel-w": `${width}px` } as React.CSSProperties}>
      <div
        className="panel-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="Panel width"
        aria-valuenow={width}
        aria-valuemin={340}
        tabIndex={0}
        title="Drag to resize · double-click to reset"
        onPointerDown={startResize}
        onDoubleClick={() => resizeTo(420)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") resizeTo(width + 24);
          else if (e.key === "ArrowRight") resizeTo(width - 24);
          else return;
          e.preventDefault();
        }}
      />
      {children}
      {agent && (
        <div className="ask-foot">
          {err && (
            <div className="msg bad" role="alert">
              {err}
            </div>
          )}
          {script && (
            <div className={`ask-about hue-${hueOf(script.id)}`} role="group" aria-label="Ask about">
              <span className="muted">Ask about</span>
              {option("script", script.name, changing)}
              {option("all", "All scripts", chatting)}
            </div>
          )}
          <form
            className="ask-bar prompt"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            <AskInput
              value={draft}
              onChange={onDraft}
              label={!subject ? "Ask AI" : steering ? "Add to the change in progress" : "Ask for a change to this script"}
              placeholder={steering ? "Add to this…" : subject ? "Ask for a change…" : "Ask anything…"}
            />
            <AgentPicker api={api} harnesses={state.harnesses} up />
            {target && !draft.trim() ? (
              <button className="send-btn stop-btn" type="button" disabled={target.stopping} aria-label={target.stopping ? "Stopping…" : "Stop"} title={target.stopping ? "Stopping…" : "Stop"} onClick={() => api.stop(target.id).catch((e) => setErr(e.message))}>
                {target.stopping ? <LoaderCircle size={16} className="spin" aria-hidden /> : <Square size={13} fill="currentColor" aria-hidden />}
              </button>
            ) : (
              <button className="primary send-btn" type="submit" disabled={!draft.trim() || busy} aria-label="Send" title="Send (Enter)">
                <ArrowUp size={17} aria-hidden />
              </button>
            )}
          </form>
        </div>
      )}
    </aside>
  );
}

export const focusPrompt = () => document.querySelector<HTMLTextAreaElement>(".prompt textarea")?.focus();
