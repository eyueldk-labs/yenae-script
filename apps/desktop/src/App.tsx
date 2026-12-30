import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Eye, MessageCircleQuestion, Plus, RefreshCw, RotateCcw, Search, Settings, Sparkles, Undo2, X } from "lucide-react";
import { InstallNote, isInstalled, isIos } from "./Install";
import { Api, EngineError, NotAdded, connect, isRemote, isTauri, type EngineStatus, type RunDetail, type RunEvent, type ScriptWindow, type State } from "./api";
import { missing, startValues } from "./Form";
import { ConfirmDeleteDialog, NewScriptDialog, RenameDialog, SettingsDialog, modalOpen } from "./Dialogs";
import { EditScriptDialog } from "./EditScript";
import { Home, attentionOf, packagesOf } from "./Home";
import { Panel, type Opening } from "./Panel";
import { ScriptWindowView, useOpenWindow } from "./ScriptWindow";
import { agentOf, isLive } from "./fmt";
import { store } from "./store";
import { useRunFeedback } from "./feedback";
import { AskButton, CHAT, Chat, conversationOf, workingChat } from "./Assistant";
import { Side, focusPrompt } from "./Side";
import { Logo } from "./Logo";
import { savedPick } from "./AgentPicker";
import { setHueIds } from "./icons";
import { applyUpdate, reportUiReady, useUpdateStatus } from "./updates";

/** "2 scripts are in an older layout…" / "1 script was written for an older version…". */
function oldScriptsNote(layout: number, api: number) {
  const n = (k: number) => (k === 1 ? "1 script" : `${k} scripts`);
  if (layout && !api) return `${n(layout)} ${layout === 1 ? "is" : "are"} in an older layout the app no longer reads.`;
  return `${n(layout + api)} ${layout + api === 1 ? "was" : "were"} written for an older version of the app.`;
}

export function App() {
  const [api, setApi] = useState<Api | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [online, setOnline] = useState(false);
  const [runs, setRuns] = useState<Record<string, RunDetail>>({});
  const [selected, setSelected] = useState<string | null>(() => store.get("selected", null));
  const [opening, setOpening] = useState<Opening>({ key: 0 });
  const [dialog, setDialog] = useState<null | "new" | "settings">(null);
  const [editing, setEditing] = useState<{ id: string; text?: string } | null>(null);
  const [renaming, setRenaming] = useState<{ what: "script" | "package"; id: string } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  // After deleting: "Deleted X · Undo", until dismissed or replaced.
  const [undo, setUndo] = useState<{ trash: string; name: string } | null>(null);
  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => setUndo(null), 12_000);
    return () => clearTimeout(t);
  }, [undo]);
  const [query, setQuery] = useState("");
  const [announce, setAnnounce] = useState("");
  const [tick, setTick] = useState(0);
  const search = useRef<HTMLInputElement>(null);

  // Set when the background engine couldn't start: why, its last words, and the log file.
  const [engineFail, setEngineFail] = useState<EngineStatus | null>(null);
  // On another device that has to be added on the computer first: why, if an invite didn't work.
  const [notAdded, setNotAdded] = useState<{ why: string } | null>(null);
  const [connectKey, setConnectKey] = useState(0);
  useEffect(() => {
    connect()
      .then((c) => setApi(new Api(c)))
      .catch((e) => (e instanceof EngineError ? setEngineFail(e.status) : e instanceof NotAdded ? setNotAdded({ why: e.message }) : setError(e.message)));
  }, [connectKey]);

  // Relative times ("4 min ago", "next in 6 min") stay true while the window is left open.
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  const refresh = useCallback(async () => {
    if (!api) return;
    try {
      const s = await api.state();
      setState(s);
      setRuns((prev) => {
        const next = { ...prev };
        // A state fetched while a run was live can arrive after the run's "finished"
        // message; never let it turn a finished run back into a live one.
        // A snapshot can also be older than output already streamed in: keep the longer log.
        for (const r of s.live) {
          const had = prev[r.id];
          if (had && !isLive(had)) continue;
          next[r.id] = had && had.events.length > r.events.length ? { ...r, events: had.events } : r;
        }
        return next;
      });
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [api]);

  // Output that arrives before its run's record is kept here until the record does.
  const early = useRef<Record<string, RunEvent[]>>({});

  useEffect(() => {
    if (!api) return;
    refresh();
    // A finished run's stored events are the full truth: replace whatever was streamed.
    const settle = (id: string) =>
      api
        .getRun(id)
        .then((r) => setRuns((p) => ({ ...p, [id]: r })))
        .catch(() => {});
    return api.listen(
      (m) => {
        if (m.type === "state") refresh();
        else if (m.type === "run") {
          setRuns((prev) => {
            const before = prev[m.run.id];
            // A new or finished run changes schedules and last results: fetch them again.
            if (!before || (isLive(before) && !isLive(m.run))) queueMicrotask(refresh);
            if (before && isLive(before) && !isLive(m.run)) queueMicrotask(() => settle(m.run.id));
            const events = before?.events.length ? before.events : (early.current[m.run.id] ?? []);
            delete early.current[m.run.id];
            return { ...prev, [m.run.id]: { ...before, ...m.run, events } as RunDetail };
          });
          if (m.run.status === "waiting" && m.run.pendingAsk) setAnnounce(`Waiting for you: ${m.run.pendingAsk.request.message}`);
        } else
          setRuns((prev) => {
            const r = prev[m.runId];
            if (!r) {
              (early.current[m.runId] ??= []).push(m.event);
              return prev;
            }
            const events = r.events.slice();
            const last = events[events.length - 1];
            // The engine merges consecutive output chunks; mirror that here.
            if (last && (m.event.t === "out" || m.event.t === "err") && last.t === m.event.t && m.event.at - last.at < 1000 && last.text.length < 8000)
              events[events.length - 1] = { ...last, text: last.text + m.event.text };
            else events.push(m.event);
            return { ...prev, [m.runId]: { ...r, events } };
          });
      },
      (up) => {
        setOnline(up);
        if (up) refresh();
      },
    );
  }, [api, refresh]);

  useEffect(() => store.set("selected", selected), [selected]);

  const script = state?.scripts.find((s) => s.id === selected) ?? null;
  // The chat's conversation (null: a new one), and whether the right side shows it (over the open script, if any).
  const [chat, setChatRaw] = useState<string | null>(() => store.get("chat", null));
  const [chatOpen, setChatOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const setChat = (c: string | null) => {
    setChatRaw(c);
    store.set("chat", c);
  };
  if (state) setHueIds(state.scripts.map((s) => s.id));
  const [allAlerts, setAllAlerts] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  // Once the engine answered and the window drew, this version is known to work.
  useEffect(() => {
    if (state) reportUiReady();
  }, [!!state]);
  // Updates download by themselves; this only shows what is ready or just happened.
  const upd = useUpdateStatus();
  const [laterFor, setLaterFor] = useState<string | null>(null);
  // An update error dismissed here stays hidden until a different one comes.
  const [hiddenError, setHiddenError] = useState<string | null>(null);
  const shownError = upd?.error && upd.error !== hiddenError ? upd.error : null;

  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const attention = useMemo(() => (state ? attentionOf(state, runs) : { needs: [], running: [] }), [state, runs, tick]);

  // A dot on the tray icon and notifications, for what happens while the window isn't in front.
  useRunFeedback(state, runs, attention.needs.filter((n) => !dismissed.has(n.run)).length);

  // Scripts that moved to packages of their own: what this window remembers for them follows.
  useEffect(() => {
    if (!state?.moved) return;
    for (const [from, to] of Object.entries(state.moved)) {
      for (const k of ["values", "valuesAt"]) {
        const v = store.get<unknown>(`${k}:${from}`, null);
        if (v !== null && store.get<unknown>(`${k}:${to}`, null) === null) store.set(`${k}:${to}`, v);
      }
    }
    if (selected && state.moved[selected]) setSelected(state.moved[selected]!);
  }, [state?.moved]);

  // The tray's right-click menu has Scripts, grouped by package like the home screen, to run
  // one without opening the window. A package with one script is just that script.
  const trayItems = state
    ? JSON.stringify(
        packagesOf(state).map((p) => {
          const scripts = p.scripts.map((s) => ({ id: s.id, name: s.name, presets: (state.presets[s.id] ?? []).map((x) => x.name) }));
          return scripts.length === 1 ? { type: "script", ...scripts[0] } : { type: "folder", name: p.name, scripts };
        }),
      )
    : "";
  useEffect(() => {
    if (!isTauri() || !state) return;
    import("@tauri-apps/api/core").then(({ invoke }) => invoke("set_tray_scripts", { items: JSON.parse(trayItems) }).catch(() => {}));
  }, [trayItems]);
  const quickRunRef = useRef<(id: string, fromTray?: boolean, preset?: number | null) => void>(() => {});
  useEffect(() => {
    if (!isTauri()) return;
    let off: (() => void) | undefined;
    import("@tauri-apps/api/event").then(({ listen }) =>
      listen<{ script: string; preset?: number | null }>("tray-run", (e) => quickRunRef.current(e.payload.script, true, e.payload.preset)).then((u) => (off = u)),
    );
    return () => off?.();
  }, []);

  // The hotkey shows the window: put the cursor in search, launcher-style.
  useEffect(() => {
    if (!isTauri()) return;
    let off: (() => void) | undefined;
    import("@tauri-apps/api/event").then(({ listen }) =>
      listen("shown", () => {
        if (!modalOpen()) {
          search.current?.focus();
          search.current?.select();
        }
      }).then((u) => (off = u)),
    );
    return () => off?.();
  }, []);

  // Opening or closing a panel changes how many columns fit. Where the browser can, the
  // cards glide to their new places, and the chosen card is brought back into view.
  const glide = (update: () => void, after?: () => void) => {
    const vt = (document as any).startViewTransition as undefined | ((cb: () => void) => unknown);
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (vt && !reduce) {
      // A transition that gets skipped (another one started) is fine: the update still happens.
      const t = vt.call(document, () => flushSync(update)) as { ready?: Promise<void>; finished?: Promise<void>; updateCallbackDone?: Promise<void> };
      for (const p of [t?.ready, t?.finished]) p?.catch(() => {});
      (t?.updateCallbackDone ?? Promise.resolve()).then(after, after);
    } else {
      flushSync(update);
      after?.();
    }
  };
  /** Scrolls a script's card back into view once the new layout is in place. */
  const reveal = (id: string | null) =>
    id && requestAnimationFrame(() => document.querySelector<HTMLElement>(`.home [data-tile][data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" }));
  // Whether the last input was a key press: focus goes back to a card only for keyboard users.
  const viaKeyboard = useRef(false);
  const openedByKeyboard = useRef(false);
  useEffect(() => {
    const key = () => (viaKeyboard.current = true);
    const pointer = () => (viaKeyboard.current = false);
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointerdown", pointer, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pointerdown", pointer, true);
    };
  }, []);
  // The animated close applies a frame later; a second Escape meanwhile must not close again.
  const closing = useRef(false);
  const sideOpen = !!script || chatOpen;
  const open = (id: string, at: Omit<Opening, "key"> = {}) => {
    closing.current = false;
    openedByKeyboard.current = viaKeyboard.current;
    if (id === CHAT) {
      const asking = at.run ? runs[at.run] : undefined;
      return openChat(asking && conversationOf(asking));
    }
    const change = () => {
      setSelected(id);
      setChatOpen(false);
      setOpening((o) => ({ ...at, key: o.key + 1 }));
    };
    if (sideOpen) change();
    else glide(change, () => reveal(id));
  };
  /** Shows the chat on the right: a given conversation, else the one at work, else the last. The open script stays a click away. */
  const openChat = (conversation?: string) => {
    closing.current = false;
    openedByKeyboard.current = viaKeyboard.current;
    const working = workingChat(runs);
    const show = conversation ?? (working && conversationOf(working));
    if (show) setChat(show);
    if (sideOpen) {
      flushSync(() => setChatOpen(true));
      focusPrompt();
    } else glide(() => setChatOpen(true), focusPrompt);
  };
  const close = () => {
    if (closing.current) return;
    closing.current = true;
    const was = selected;
    glide(() => {
      setSelected(null);
      setChatOpen(false);
      closing.current = false;
    }, () => reveal(was));
    // Keyboard users go back to the card the panel came from, or to Ask AI.
    if (openedByKeyboard.current)
      requestAnimationFrame(() => (document.querySelector<HTMLElement>(was ? `[data-tile][data-id="${CSS.escape(was)}"]` : ".ai-btn") || search.current)?.focus({ preventScroll: true }));
  };

  // On another device a script's window shows in this page; on the computer it is a real one.
  const shown = useOpenWindow(api, runs);
  const showWindow = (w: ScriptWindow) => {
    if (!isRemote()) api?.showWindow(w.label).catch((e) => setError(e.message));
    else if (w.url) window.open(w.url, "_blank", "noopener");
    else shown.open(w.label);
  };

  // Run from the catalog with the form's last values; a missing value opens the form instead.
  /** Runs a script with its last values; one that still needs input opens instead (from the tray: brought forward). */
  const quickRun = async (id: string, fromTray = false, preset?: number | null) => {
    const s = state?.scripts.find((x) => x.id === id);
    if (!s || !api) return;
    const saved = typeof preset === "number" ? state?.presets[id]?.[preset]?.values : undefined;
    // The same values the form opens with, so the card and the form agree.
    const values = { ...startValues(s, state?.lastRuns[id]).values, ...saved };
    if (s.error || missing(s.params, values).length) {
      if (fromTray) import("@tauri-apps/api/core").then(({ invoke }) => invoke("show_window").catch(() => {}));
      return open(id, { focus: true });
    }
    const { id: run } = await api.run(id, values).catch((e) => (setError(e.message), { id: "" }));
    if (run) open(id, { run });
  };
  quickRunRef.current = quickRun;

  // Ctrl/Cmd+K or "/" focuses search; Escape closes the panel, then clears search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modalOpen()) return;
      const t = e.target as HTMLElement;
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName);
      if ((e.key === "k" && (e.ctrlKey || e.metaKey)) || (e.key === "/" && !typing)) {
        e.preventDefault();
        search.current?.focus();
        search.current?.select();
      } else if (e.key === "Escape") {
        if (typing && t !== search.current && !t.closest(".prompt")) t.blur();
        else if (sideOpen && !closing.current) close();
        else if (query) {
          setQuery("");
          search.current?.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (notAdded) {
    return (
      <div className="center not-added">
        <Logo />
        <p>
          <b>{notAdded.why || "This device isn't added yet."}</b>
        </p>
        <p className="muted">On your computer, open Yenae Script, then Settings, and choose “Add a device”. Scan the code it shows with this device.{isInstalled() && isIos() && " It opens in Safari: add it to your Home Screen again from there."}</p>
      </div>
    );
  }
  if (error && !state) {
    return (
      <div className="center">
        <p>{error}</p>
        {!isTauri() && <p className="muted">In a browser, open this page with ?token=… from the engine's data folder.</p>}
        <button onClick={() => location.reload()}>Try again</button>
      </div>
    );
  }
  if (engineFail) {
    return (
      <div className="center">
        <p>
          <b>{engineFail.failed}</b>
        </p>
        <p className="muted small">Yenae Script {engineFail.version}</p>
        <div className="row">
          <button
            className="primary"
            onClick={async () => {
              setEngineFail(null);
              const { invoke } = await import("@tauri-apps/api/core");
              await invoke("restart_engine").catch(() => {});
              setConnectKey((k) => k + 1);
            }}
          >
            <RotateCcw size={15} aria-hidden /> Try again
          </button>
          <button onClick={() => navigator.clipboard?.writeText([engineFail.failed, `Version ${engineFail.version}`, ...engineFail.log].join("\n"))}>Copy details</button>
        </div>
        {engineFail.log.length > 0 && (
          <details className="tech engine-log">
            <summary>Technical details</summary>
            <pre className="log">{engineFail.log.join("\n")}</pre>
            <p className="muted small">Full log: {engineFail.logFile}</p>
          </details>
        )}
      </div>
    );
  }
  if (!state || !api) return <div className="center muted">Starting Yenae Script…</div>;

  // The script whose panel is open keeps its row (marked as open) so nothing jumps.
  // A script waiting for an answer says so on its own card, first in the list; the chat only when open.
  const alerts = attention.needs.filter((n) => !dismissed.has(n.run) && (n.kind === "failed" || (n.id === CHAT && !chatOpen)));

  return (
    <div className={`app ${sideOpen ? "has-panel" : ""}`}>
      <div className="catalog">
        {(
          <div className={`bar ${scrolled ? "scrolled" : ""}`}>
            <span className="wordmark" title="Yenae Script">
              <Logo />
              <span className="wordmark-text">Yenae Script</span>
            </span>
            <div className="search">
              <Search size={16} className="search-icon" aria-hidden />
              <input
                ref={search}
                type="search"
                aria-label="Search scripts"
                placeholder="Search scripts"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    const first = document.querySelector<HTMLElement>(".home [data-tile]:not(.folder)");
                    if (first) {
                      // preventDefault stops this Enter from also landing in the form that gets focus.
                      e.preventDefault();
                      // A click from code has detail 0, like a key press, so the panel focuses its form.
                      first.click();
                    }
                  }
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    document.querySelector<HTMLElement>(".home [data-tile]")?.focus();
                  }
                }}
              />
              {query && (
                <button
                  className="search-clear"
                  aria-label="Clear search"
                  onClick={() => {
                    setQuery("");
                    search.current?.focus();
                  }}
                >
                  <X size={14} aria-hidden />
                </button>
              )}
            </div>
            <span className="grow" />
            {!online && (
              <span className="offline" role="status" title="Lost the connection to the engine. Reconnecting…">
                Reconnecting…
              </span>
            )}
            <button className="new-btn" onClick={() => setDialog("new")} aria-label="New script" title="New script">
              <Plus size={16} aria-hidden />
              <span className="label">New script</span>
              <span className="label-short">New</span>
            </button>
            <button className="ib" title="Settings" aria-label="Settings" onClick={() => setDialog("settings")}>
              <Settings size={18} />
            </button>
          </div>
        )}
        <main className="catalog-body" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 2)}>
          {!query && <InstallNote once />}
          {!query && state.legacy.length + (state.oldApi?.length ?? 0) > 0 && (
            <div className="update-bar note-bar legacy-bar" role="status">
              <span className="grow">{oldScriptsNote(state.legacy.length, state.oldApi?.length ?? 0)}</span>
              {savedPick(state.harnesses) ? (
                <button
                  className="primary small-btn"
                  onClick={async () => {
                    try {
                      const r = await api.updateScripts(savedPick(state.harnesses)!);
                      openChat(r.conversation);
                    } catch (e: any) {
                      setError(e.message);
                    }
                  }}
                >
                  <Sparkles size={14} aria-hidden /> Update them
                </button>
              ) : (
                <span className="muted small">Install an AI agent such as Claude Code to update them.</span>
              )}
            </div>
          )}
          {/* After an update nothing pops up: its notes are under Settings → What's new. */}
          {!query && upd && (upd.applying || shownError || (upd.ready && laterFor !== upd.ready)) && (
            <div className={`update-bar ${shownError ? "bad" : ""}`} role="status">
              <span className={`dot ${shownError ? "failed" : "ok"}`} aria-hidden />
              <span className="grow">
                {upd.applying ? (
                  "Updating…"
                ) : shownError ? (
                  shownError
                ) : upd.waiting ? (
                  <>Version {upd.ready} installs once the work under way is done.</>
                ) : (
                  <>Version {upd.ready} is ready.</>
                )}
              </span>
              {upd.ready && !upd.applying && !upd.waiting && !shownError && (
                <button className="primary small-btn" onClick={() => applyUpdate().catch(() => {})}>
                  <RefreshCw size={14} aria-hidden /> Restart to update
                </button>
              )}
              {!upd.applying && (
                <button
                  className="ib"
                  aria-label={shownError ? "Dismiss" : "Later"}
                  title={shownError ? "Dismiss" : "Later"}
                  onClick={() => (shownError ? setHiddenError(shownError) : setLaterFor(upd.ready))}
                >
                  <X size={16} aria-hidden />
                </button>
              )}
            </div>
          )}
          {!query && alerts.length > 0 && (
            // What needs the user: one row each, each with the one thing to do about it. Two at most
            // until "more" is pressed. An alert for the script already open is hidden (the panel says it).
            <ul className="alerts" aria-label="Needs you">
              {(allAlerts || alerts.length <= 2 ? alerts : alerts.slice(0, 1)).map((n) => (
                <li key={n.run} className={`alert ${n.kind} ${n.id === selected ? "current" : ""}`} aria-current={n.id === selected || undefined}>
                  <span className={`dot ${n.kind}`} aria-hidden />
                  <span className="grow alert-text">
                    <b>{n.name}</b> {n.kind === "waiting" ? "is waiting for your answer" : `failed ${n.when}`}
                  </span>
                  {n.id === selected ? null : (
                    <button className={`act ${n.kind === "waiting" ? "answer" : "stop"}`} onClick={() => open(n.id, { run: n.run })}>
                      {n.kind === "waiting" ? <MessageCircleQuestion size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
                      {n.kind === "waiting" ? "Answer" : "See why"}
                    </button>
                  )}
                  <button className="ib" aria-label={`Dismiss ${n.name}`} title="Dismiss" onClick={() => setDismissed((d) => new Set(d).add(n.run))}>
                    <X size={16} aria-hidden />
                  </button>
                </li>
              ))}
              {alerts.length > 2 && !allAlerts && (
                <li className="alert more-alerts">
                  <button className="link" onClick={() => setAllAlerts(true)}>
                    +{alerts.length - 1} more
                  </button>
                </li>
              )}
            </ul>
          )}
          <Home
            api={api}
            state={state}
            runs={runs}
            selected={selected}
            onOpen={(id, focus, run) => open(id, { focus, run })}
            onRun={quickRun}
            onEdit={(id) => setEditing({ id })}
            onRename={(id) => setRenaming({ what: "script", id })}
            onRenamePackage={(id) => setRenaming({ what: "package", id })}
            onDelete={(id) => setDeleting(id)}
            onError={(e) => setError(e.message)}
            onWindow={showWindow}
            query={query}
            onClearSearch={() => {
              setQuery("");
              search.current?.focus();
            }}
          />
        </main>
        {!sideOpen && savedPick(state.harnesses) && <AskButton runs={runs} onOpen={() => openChat()} />}
      </div>

      {sideOpen && (
        <Side
          api={api}
          state={state}
          runs={runs}
          script={script}
          about={chatOpen ? "all" : "script"}
          onAbout={(about) => (about === "all" ? openChat() : setChatOpen(false))}
          conversation={chat}
          onConversation={setChat}
          draft={draft}
          onDraft={setDraft}
          onAsked={() => script && open(script.id, { tab: "changes" })}
        >
          {chatOpen && (
            <Chat
              api={api}
              runs={runs}
              setRuns={setRuns}
              harnesses={state.harnesses}
              conversation={chat}
              onNew={() => {
                setChat(null);
                focusPrompt();
              }}
              onIdea={(text) => {
                setDraft(text);
                focusPrompt();
              }}
              onClose={close}
            />
          )}
          {script && (
            <Panel
              key={script.id}
              api={api}
              script={script}
              state={state}
              runs={runs}
              setRuns={setRuns}
              opening={opening}
              hidden={chatOpen}
              onClose={close}
              onEdit={(text) => setEditing({ id: script.id, text })}
              onRename={() => setRenaming({ what: "script", id: script.id })}
              onDelete={() => setDeleting(script.id)}
              onWindow={showWindow}
            />
          )}
        </Side>
      )}

      {shown.label && <ScriptWindowView key={shown.label} api={api} label={shown.label} title={shown.title} online={online} onBack={shown.back} />}

      {(undo || error) && (
        <div className="toasts">
          {undo && (
            <div className="update-bar note-bar" role="status">
              <span className="grow">Deleted {undo.name}</span>
              <button
                onClick={async () => {
                  const u = undo;
                  setUndo(null);
                  try {
                    await api.restoreScript(u.trash);
                    refresh();
                  } catch (e: any) {
                    setError(e.message);
                  }
                }}
              >
                <Undo2 size={14} aria-hidden /> Undo
              </button>
              <button className="ib" aria-label="Dismiss" title="Dismiss" onClick={() => setUndo(null)}>
                <X size={16} />
              </button>
            </div>
          )}
          {error && (
            <div className="update-bar bad" role="alert">
              <span className="grow">{error}</span>
              <button className="ib" aria-label="Dismiss" title="Dismiss" onClick={() => setError(null)}>
                <X size={16} />
              </button>
            </div>
          )}
        </div>
      )}
      <div className="sr-only" aria-live="polite">
        {announce}
      </div>
      {editing && (
        <EditScriptDialog
          api={api}
          script={{ id: editing.id, name: state.scripts.find((s) => s.id === editing.id)?.name ?? "script" }}
          harnesses={state.harnesses}
          working={Object.values(runs).filter((r) => r.script === editing.id && isLive(r)).map(agentOf).find(Boolean)}
          initial={editing.text}
          onClose={() => setEditing(null)}
          onStarted={() => {
            const id = editing.id;
            setEditing(null);
            open(id, { tab: "changes" });
          }}
          onSaved={refresh}
        />
      )}
      {renaming && (
        <RenameDialog
          what={renaming.what}
          name={(renaming.what === "script" ? state.scripts : state.projects).find((x) => x.id === renaming.id)?.name ?? ""}
          onClose={() => setRenaming(null)}
          onRename={async (name) => {
            await (renaming.what === "script" ? api.renameScript : api.renamePackage)(renaming.id, name);
            await refresh();
          }}
        />
      )}
      {deleting && (
        <ConfirmDeleteDialog
          name={state.scripts.find((s) => s.id === deleting)?.name ?? "this script"}
          onClose={() => setDeleting(null)}
          onDelete={async () => {
            const id = deleting;
            const name = state.scripts.find((s) => s.id === id)?.name ?? "Script";
            setDeleting(null);
            if (selected === id) close();
            try {
              const { trash } = await api.deleteScript(id);
              setUndo({ trash, name });
              refresh();
            } catch (e: any) {
              setError(e.message);
            }
          }}
        />
      )}
      {dialog === "new" && (
        <NewScriptDialog
          api={api}
          state={state}
          onClose={() => setDialog(null)}
          onCreated={async (id, written) => {
            setDialog(null);
            await refresh();
            open(id, written ? { tab: "changes" } : {});
          }}
        />
      )}
      {dialog === "settings" && <SettingsDialog api={api} state={state} onClose={() => setDialog(null)} onSaved={refresh} />}
    </div>
  );
}
