/**
 * A script's window on another device: its page in a sandboxed frame. The frame reaches only
 * its script, through this page: it hands us a port (the engine's bridge.ts), and what comes
 * over it goes to the engine, and back.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ExternalLink, X } from "lucide-react";
import { Api, connect, isRemote, type RunSummary, type ScriptWindow, type WindowMsg, type WindowPage } from "./api";
import { holdModal } from "./Dialogs";
import { isLive } from "./fmt";

const HASH = "#window=";
/** Labels hold only letters, digits and dashes. */
const labelInAddress = () => (isRemote() && location.hash.startsWith(HASH) ? location.hash.slice(HASH.length) : null);

/** The window this page is all about: one opened in a browser window of its own. */
export const aloneLabel = () => (location.search === "?own" ? labelInAddress() : null);

const allWindows = (runs: Record<string, RunSummary>) => Object.values(runs).flatMap((r) => (isLive(r) ? (r.windows ?? []).map((w) => ({ run: r.id, ...w })) : []));

/** Which script's window the launcher shows, kept in the address so the browser's Back leaves it. */
export function useOpenWindow(api: Api | null, runs: Record<string, RunSummary>) {
  const [label, setLabel] = useState(labelInAddress);
  useEffect(() => {
    if (!isRemote()) return;
    const look = () => setLabel(labelInAddress());
    window.addEventListener("popstate", look);
    return () => window.removeEventListener("popstate", look);
  }, []);
  const open = useCallback((to: string) => {
    if (labelInAddress()) history.replaceState(null, "", HASH + to);
    else history.pushState(null, "", HASH + to);
    setLabel(to);
  }, []);
  const back = useCallback(() => {
    // Not history.back(): links followed inside the window are in the history too.
    history.replaceState(null, "", "/");
    setLabel(null);
  }, []);

  // A script started here shows its windows here, as they open.
  const seen = useRef(new Set<string>());
  const [started, again] = useState(0);
  useEffect(() => api?.onStarted(() => again((n) => n + 1)), [api]);
  useEffect(() => {
    if (!api || !isRemote()) return;
    for (const w of allWindows(runs)) {
      const key = `${w.run} ${w.label}`;
      // Closed to the background, it shows again when its script says so.
      if (w.hidden) seen.current.delete(key);
      if (!api.started.has(w.run) || w.hidden || w.url || seen.current.has(key)) continue;
      seen.current.add(key);
      open(w.label);
    }
  }, [api, runs, open, started]);

  return { label, title: label ? allWindows(runs).find((w) => w.label === label)?.title : undefined, open, back };
}

/** The window's page, connected to its script. `onClosed`: it is gone; `onBack`: its view asked to be put away. */
function Frame({ api, label, online, onPage, onClosed, onBack }: { api: Api; label: string; online: boolean; onPage?: (page: WindowPage) => void; onClosed: () => void; onBack: () => void }) {
  const [page, setPage] = useState<WindowPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const now = useRef({ onPage, onClosed, onBack });
  now.current = { onPage, onClosed, onBack };

  useEffect(() => {
    if (!online || page) return;
    let gone = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const ask = () =>
      api.window(label).then(
        (p) => {
          if (gone) return;
          setError(null);
          setPage(p);
          now.current.onPage?.(p);
        },
        (e) => {
          if (gone) return;
          setError(e.message);
          retry = setTimeout(ask, 2000);
        },
      );
    ask();
    return () => {
      gone = true;
      clearTimeout(retry);
    };
  }, [api, label, online, page]);

  useEffect(() => {
    if (!page || !("ticket" in page)) return;
    const fromView = ({ data: msg }: MessageEvent<WindowMsg>) => {
      if (msg.kind === "minimize") now.current.onBack();
      else if (!api.tellWindow(label, msg) && msg.kind === "call") port.current?.postMessage({ kind: "reply", call: msg.id, error: "Your computer can't be reached right now." });
    };
    const onMessage = (e: MessageEvent) => {
      // Only the script's own page knows the ticket: the frame may have gone on to a website.
      if (e.source !== frame.current?.contentWindow || e.data?.yenae !== page.ticket || !e.ports[0]) return;
      port.current?.close();
      port.current = e.ports[0];
      port.current.onmessage = fromView;
    };
    window.addEventListener("message", onMessage);
    const off = api.onWindow(label, (msg) => (msg.kind === "closed" ? now.current.onClosed() : port.current?.postMessage(msg)));
    return () => {
      off();
      window.removeEventListener("message", onMessage);
      port.current?.close();
      port.current = null;
      api.tellWindow(label, { kind: "bye" });
    };
  }, [api, label, page]);

  // Connected again: what it had asked is lost, and it gets the state as it is now.
  const was = useRef(online);
  useEffect(() => {
    if (online && !was.current && port.current) {
      port.current.postMessage({ kind: "lost" });
      api.tellWindow(label, { kind: "hello" });
    }
    was.current = online;
  }, [api, label, online]);

  if (error) return <div className="center muted">{error}</div>;
  if (!page) return <div className="center muted">Opening…</div>;
  if (!("src" in page)) return <div className="center"><a href={page.url}>{page.url}</a></div>;
  return (
    <iframe
      ref={frame}
      className="sw-frame"
      title={page.title}
      src={page.src}
      sandbox="allow-scripts allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox"
      allow="clipboard-write *; fullscreen *"
    />
  );
}

/** A script's window over the launcher: the whole screen on a phone, its own size where there is room. */
export function ScriptWindowView({ api, label, title, online, onBack }: { api: Api; label: string; title?: string; online: boolean; onBack: () => void }) {
  const [page, setPage] = useState<WindowPage | null>(null);
  const [width, height] = page?.size ?? [380, 480];
  const back = useRef(onBack);
  back.current = onBack;
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    const release = holdModal();
    const before = document.activeElement as HTMLElement | null;
    box.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && back.current();
    window.addEventListener("keydown", onKey);
    return () => {
      release();
      window.removeEventListener("keydown", onKey);
      if (before?.isConnected) before.focus();
    };
  }, []);
  const name = title ?? page?.title ?? "Window";
  return (
    <div className="sw-back" onMouseDown={(e) => e.target === e.currentTarget && onBack()}>
      <section ref={box} tabIndex={-1} className="sw" role="dialog" aria-modal="true" aria-label={name} style={{ "--w": `${width}px`, "--h": `${height}px` } as React.CSSProperties}>
        <header className="sw-bar">
          <button className="ib" aria-label="Back" title="Back (it stays open)" onClick={onBack}>
            <ChevronLeft size={18} aria-hidden />
          </button>
          <b className="grow sw-title">{name}</b>
          {!online && <span className="offline">Reconnecting…</span>}
          <button
            className="ib sw-own"
            aria-label="Open in its own window"
            title="Open in its own window"
            onClick={() => {
              if (window.open(`/?own${HASH}${label}`, label, `popup,width=${width},height=${height}`)) onBack();
            }}
          >
            <ExternalLink size={16} aria-hidden />
          </button>
          <button className="ib" aria-label="Close window" title="Close window" onClick={() => api.tellWindow(label, { kind: "close" }) && onBack()}>
            <X size={18} aria-hidden />
          </button>
        </header>
        <Frame api={api} label={label} online={online} onPage={setPage} onClosed={onBack} onBack={onBack} />
      </section>
    </div>
  );
}

/** A script's window as a browser window of its own. */
export function WindowAlone({ label }: { label: string }) {
  const [api, setApi] = useState<Api | null>(null);
  const [online, setOnline] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    connect().then((c) => setApi(new Api(c)), (e) => setNote(e.message || "This device isn't added yet."));
  }, []);
  useEffect(
    () =>
      api?.listen((m) => {
        const w: ScriptWindow | undefined = m.type === "run" ? m.run.windows?.find((x) => x.label === label) : undefined;
        if (w) document.title = w.title;
      }, setOnline),
    [api, label],
  );
  const leave = () => {
    window.close();
    // A browser only closes what a page opened.
    setNote("This window is closed.");
  };
  if (note) return <div className="center muted">{note}</div>;
  if (!api) return <div className="center muted">Opening…</div>;
  return <Frame api={api} label={label} online={online} onPage={(p) => (document.title = p.title)} onClosed={leave} onBack={() => {}} />;
}
