import { useCallback, useEffect, useRef, useState } from "react";
import { AppWindow, ArrowUp, ChevronLeft, ChevronRight, Ellipsis, Pencil, X } from "lucide-react";
import type { Api, Layout, LayoutItem, RunDetail, RunSummary, Script, State } from "./api";
import { folderWith, toggleInFolder } from "./layoutOps";
import { ParamForm, defaults, fieldId, fmtValue, labelOf, missing, splitUnit, startValues } from "./Form";
import { RunOutput, friendlyError, plainError } from "./Output";
import { Transcript } from "./Transcript";
import { modalOpen, preferredHarness } from "./Dialogs";
import { SchedulePanel } from "./Schedule";
import { PresetBar } from "./Presets";
import { openPage } from "./PageHost";
import { Menu, type MenuEntry } from "./Menu";
import { Glyph, hueOf } from "./icons";
import { MOD, SOURCE, STATUS, agentOf, fmtAgo, fmtDur, fmtParams, isLive, lastLabel } from "./fmt";
import { store } from "./store";

export type Tab = "run" | "history" | "schedule" | "changes";
export type Opening = { run?: string; tab?: Tab; focus?: boolean; key: number };
type Msg = { text: string; tone: "bad" | "note"; undo?: () => void };

/**
 * One script beside the catalog: its form and Run, the run it is showing, its
 * history and its schedule. While a run is live the form folds into one line, so
 * the output and any question lead.
 */
export function Panel({
  api,
  script,
  state,
  runs,
  setRuns,
  opening,
  layout,
  onLayout,
  wide,
  onWide,
  onClose,
  onEdit,
  onDelete,
}: {
  api: Api;
  script: Script;
  state: State;
  runs: Record<string, RunDetail>;
  setRuns: React.Dispatch<React.SetStateAction<Record<string, RunDetail>>>;
  opening: Opening;
  layout: Layout;
  onLayout: (l: Layout) => void;
  wide: boolean;
  onWide: () => void;
  onClose: () => void;
  /** Opens the Edit window: "ask" with a change already described, or "code". */
  onEdit: (tab?: "ask" | "code", text?: string) => void;
  onDelete: () => void;
}) {
  const schedule = state.schedules.find((s) => s.script === script.id) ?? null;
  // The form starts from whichever is newer: what you last typed, or the values of the last run
  // (which may have been a scheduled or agent run). Either way you rarely retype.
  const [initial] = useState(() => startValues(script, state.lastRuns[script.id]));
  const [values, setValuesRaw] = useState<Record<string, unknown>>(initial.values);
  const [prefilled, setPrefilled] = useState(initial.fromRun && Object.keys(script.params).length > 0);
  const setValues = (v: Record<string, unknown>) => {
    setValuesRaw(v);
    setPrefilled(false);
    store.set(`valuesAt:${script.id}`, Date.now());
  };
  const [invalid, setInvalid] = useState<string[]>([]);
  const [history, setHistory] = useState<RunSummary[]>([]);
  // The run shown under the form: one started or opened here. Older runs are in History.
  // A failed last run is shown straight away, in the same place as any other result.
  const [shownRun, setShownRun] = useState<string | null>(() => {
    const l = state.lastRuns[script.id];
    return opening.run ?? (l?.status === "failed" ? l.id : null);
  });
  // An agent at work on the script: open on its Changes, where it can be watched.
  const [tab, setTab] = useState<Tab>(
    () => opening.tab ?? (Object.values(runs).some((r) => r.script === script.id && r.source === "agent" && isLive(r)) ? "changes" : "run"),
  );
  // A past change opened from Changes.
  const [changeRun, setChangeRun] = useState<string | null>(null);
  // A run opened from History shows there, with a way back to the list.
  const [histRun, setHistRun] = useState<string | null>(null);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const root = useRef<HTMLElement>(null);
  const runButton = useRef<HTMLButtonElement>(null);

  useEffect(() => store.set(`values:${script.id}`, values), [script.id, values]);

  useEffect(() => {
    const agentRun = !!opening.run && runs[opening.run]?.source === "agent";
    if (opening.run && !agentRun) setShownRun(opening.run);
    if (opening.tab || opening.run) setTab(opening.tab ?? (agentRun ? "changes" : "run"));
    if (!opening.focus) return;
    requestAnimationFrame(() => {
      const first = root.current?.querySelector<HTMLElement>(".run-form input, .run-form select, .run-form textarea");
      (first ?? runButton.current)?.focus();
    });
  }, [opening.key]);

  const loadHistory = useCallback(() => api.runs(script.id).then(setHistory).catch(() => {}), [api, script.id]);
  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const liveOf = (agent: boolean) =>
    Object.values(runs)
      .filter((r) => r.script === script.id && isLive(r) && (r.source === "agent") === agent)
      .sort((a, b) => b.startedAt - a.startedAt)[0];
  // Runs of the script, and an agent changing it, are kept apart: Run vs Changes.
  const live = liveOf(false);
  const liveAgent = liveOf(true);
  const runId = live?.id ?? (shownRun && runs[shownRun]?.source !== "agent" ? shownRun : null);
  const run = runId ? runs[runId] : null;
  const last = state.lastRuns[script.id] ? (runs[state.lastRuns[script.id]!.id] ?? state.lastRuns[script.id]!) : null;

  // When a run ends: refresh history and, if focus fell off the page, put it on Run.
  // When a change finishes while it's being watched, its result stays in view.
  const wasAgent = useRef(liveAgent?.id);
  useEffect(() => {
    if (!liveAgent) {
      loadHistory();
      if (wasAgent.current) setChangeRun(wasAgent.current);
    }
    wasAgent.current = liveAgent?.id;
  }, [liveAgent?.id]);
  const liveId = live?.id;
  const wasLive = useRef(liveId);
  useEffect(() => {
    if (!liveId) {
      loadHistory();
      if (wasLive.current) {
        setShownRun(wasLive.current);
        requestAnimationFrame(() => {
          if (!document.activeElement || document.activeElement === document.body) runButton.current?.focus();
        });
      }
    }
    wasLive.current = liveId;
  }, [liveId, loadHistory]);

  // Load a finished run's output when it's shown but not in memory.
  useEffect(() => {
    for (const id of [runId, histRun, changeRun]) {
      if (id && (!runs[id] || (runs[id]!.events.length === 0 && !isLive(runs[id]!)))) {
        api
          .getRun(id)
          .then((r) => setRuns((p) => (p[r.id] && p[r.id]!.events.length > r.events.length ? p : { ...p, [r.id]: r })))
          .catch(() => {});
      }
    }
  }, [runId, histRun, changeRun]);

  const start = async (params = values) => {
    const miss = missing(script.params, params);
    if (miss.length) {
      setTab("run");
      setInvalid(miss);
      setMsg({ text: `Fill in ${miss.map((k) => labelOf(k, script.params[k]!)).join(", ")}.`, tone: "bad" });
      requestAnimationFrame(() => document.getElementById(fieldId(miss[0]!))?.focus());
      return;
    }
    setInvalid([]);
    setMsg(null);
    try {
      const { id } = await api.run(script.id, params);
      // The engine's "run" message usually arrives first; if not, a placeholder holds the
      // spot and the first message fills it in (keeping any output already streamed).
      setRuns((p) => ({
        ...p,
        [id]: p[id] ?? { id, script: script.id, params, source: "manual", status: "running", exitCode: null, error: null, startedAt: Date.now(), endedAt: null, events: [] },
      }));
      setShownRun(id);
      setTab("run");
      // The form is replaced by the live bar: keep focus on something real (Stop).
      requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(".live-bar .stop")?.focus());
    } catch (e: any) {
      setMsg({ text: e.message, tone: "bad" });
    }
  };

  // Ctrl/Cmd+Enter runs from anywhere in the window.
  const startRef = useRef(start);
  startRef.current = start;
  const liveRef = useRef(live);
  liveRef.current = live;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || modalOpen()) return;
      e.preventDefault();
      if (!liveRef.current && !script.error) startRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [script.error]);

  const params = Object.entries(script.params);
  const agent = preferredHarness(state.harnesses);
  const scheduleOn = !!schedule?.enabled;
  const schedLast = schedule?.last ? (runs[schedule.last.id] ?? schedule.last) : null;
  const errLine = (r: RunSummary | RunDetail) =>
    ("events" in r ? r.events.filter((e) => e.t === "err").map((e) => (e as { text: string }).text).join("") : "")
      .trim()
      .split("\n")
      .find((l) => l.trim() && !/^\s+at\s/.test(l)) ?? r.error ?? "";

  const fixFailure = (r: RunDetail) => {
    const err = r.events
      .filter((e) => e.t === "err")
      .map((e) => (e as { text: string }).text)
      .join("")
      .trim()
      .split("\n")
      .slice(-12)
      .join("\n");
    onEdit("ask", `This run failed${r.exitCode ? ` with exit code ${r.exitCode}` : ""}.\n${err || r.error || ""}\n\nFind the cause and fix it.`);
  };

  const menuItems: MenuEntry[] = [
    { label: "Edit…", onSelect: () => onEdit() },
    "separator",
    { heading: "In groups" },
    ...layout.items
      .filter((i): i is Extract<LayoutItem, { type: "folder" }> => i.type === "folder")
      .map((f) => ({ label: f.name, checked: f.scripts.includes(script.id), onSelect: () => onLayout(toggleInFolder(layout, script.id, f.id)) })),
    { label: "New group…", onSelect: () => onLayout(folderWith(layout, script.id).layout) },
    "separator",
    { label: "Show in folder", onSelect: () => api.reveal(script.id).catch((e) => setMsg({ text: e.message, tone: "bad" })) },
    { heading: "For developers" },
    { label: "Open file", onSelect: () => api.open(script.id).catch((e) => setMsg({ text: e.message, tone: "bad" })) },
    "separator",
    { label: "Delete…", onSelect: onDelete },
  ];

  const runsOnly = history.filter((h) => h.source !== "agent");
  const changes = history.filter((h) => h.source === "agent" && h.id !== liveAgent?.id);
  const plain = params.filter(([, p]) => !p.secret);
  const isOld = (r: RunDetail) => !isLive(r) && r.source !== "agent" && plain.length > 0 && JSON.stringify(plain.map(([k]) => r.params[k])) !== JSON.stringify(plain.map(([k]) => values[k]));

  // A failure always shows first, right under the tabs and above the form.
  const failFirst = !!run && !live && run.status === "failed";
  /** One run's result, in the Run tab or opened from History ("back" returns to the list). */
  const result = (run: RunDetail, back?: () => void) => (
              <section className={`run-output ${!isLive(run) && run.status === "failed" ? "result-box failed" : ""} ${back ? "in-history" : ""}`} aria-label="Result">
                {!isLive(run) && (
                  <div className="run-head small">
                    <span className={`dot ${run.status}`} aria-hidden />
                    <span className={run.status === "failed" ? "bad-text" : ""}>{runLabel(run)}</span>
                    <span className="muted" title={new Date(run.startedAt).toLocaleString()}>
                      · {clock(run.startedAt)} ({fmtAgo(run.endedAt ?? run.startedAt)})
                      {SOURCE[run.source] ? ` · ${SOURCE[run.source]}` : ""}
                    </span>
                    <span className="grow" />
                    {!back && (
                      <button className="link" onClick={() => setShownRun(null)}>
                        Dismiss
                      </button>
                    )}
                  </div>
                )}
                {agentOf(run) && (
                  <>
                    <div className="chat-you">{String(run.params.task ?? "")}</div>
                    <Transcript run={run} onAnswer={(id, v) => api.answer(run.id, id, v).catch((e) => setMsg({ text: e.message, tone: "bad" }))} />
                  </>
                )}
                {!isLive(run) && !agentOf(run) && run.status !== "failed" && Object.keys(run.params).length > 0 && <div className="run-with muted small">With {fmtParams(run.params, script.params)}</div>}
                {!agentOf(run) && <RunOutput
                  key={run.id}
                  run={run}
                  onAnswer={(id, v) => api.answer(run.id, id, v).catch((e) => setMsg({ text: e.message, tone: "bad" }))}
                  tech={run.status === "failed" && Object.keys(run.params).length ? [`With ${fmtParams(run.params, script.params)}`] : []}
                  footer={
                    (run.status === "failed" || isOld(run)) && (
                      <div className="row wrap after-run">
                        {isOld(run) && (
                          <button
                            onClick={() => {
                              const before = values;
                              setValues({ ...values, ...Object.fromEntries(Object.entries(run.params).filter(([k]) => !script.params[k]?.secret)) });
                              setMsg({ text: "Filled the form with this run's values.", tone: "note", undo: () => setValues(before) });
                              if (back) setTab("run");
                            }}
                          >
                            Use these values
                          </button>
                        )}
                        {run.status === "failed" && agent && !inputError(run) && (
                          <>
                            <button onClick={() => fixFailure(run)}>Ask {short(agent.name)} to fix it</button>
                            <span className="muted small">Opens a window where it works on the fix.</span>
                          </>
                        )}
                      </div>
                    )
                  }
                />}
              </section>
  );

  const output = run && result(run);

  // Drag the panel's left edge (or focus it and use the arrow keys) to make it wider or narrower.
  const [change, setChange] = useState("");
  const [asking, setAsking] = useState(false);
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

  return (
    // The panel carries the script's colour on its icon tile.
    <aside ref={root} className={`panel hue-${hueOf(script.id)} ${wide ? "wide" : ""}`} aria-label={script.name} style={{ "--panel-w": `${width}px` } as React.CSSProperties}>
      {!wide && (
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
      )}
      <header className="panel-head">
        <button className="ib back-btn" onClick={onClose} aria-label="Back to scripts">
          <ChevronLeft size={18} />
          Scripts
        </button>
        <div className="panel-title">
          <span className="panel-glyph">
            <Glyph script={script} size={22} />
          </span>
          <h2 className="grow">{script.name}</h2>
          {script.page && (
            <button className="ib" title="Open its page" aria-label="Open its page" onClick={() => openPage(script).catch((e) => setMsg({ text: String(e?.message ?? e), tone: "bad" }))}>
              <AppWindow size={16} />
            </button>
          )}
          <button className="ib" title="Edit" aria-label="Edit" onClick={() => onEdit()}>
            <Pencil size={16} />
          </button>
          <button
            className="ib"
            title="More"
            aria-label="More"
            aria-haspopup="menu"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ x: r.right - 200, y: r.bottom + 4 });
            }}
          >
            <Ellipsis size={18} />
          </button>
          <button className="ib close-btn" title="Close (Esc)" aria-label="Close" onClick={onClose}>
            <X size={17} />
          </button>
        </div>
        {script.description && <p className="desc">{script.description}</p>}
        {menu && <Menu x={menu.x} y={menu.y} label="Script" items={menuItems} onClose={() => setMenu(null)} />}
      </header>

      <div className="tabs" role="tablist" aria-label="Script">
        {(
          [
            ["run", "Run", ""],
            ["history", "History", ""],
            ["schedule", "Schedule", ""],
            ["changes", "Changes", ""],
          ] as const
        ).map(([id, label, extra]) => (
          <button
            key={id}
            id={`tab-${id}`}
            role="tab"
            aria-selected={tab === id}
            aria-controls={`panel-${id}`}
            tabIndex={tab === id ? 0 : -1}
            className={tab === id ? "on" : ""}
            onClick={() => {
              setTab(id);
              if (id === "history") setHistRun(null);
              if (id === "changes") setChangeRun(null);
            }}
            onKeyDown={(e) => {
              const order: Tab[] = ["run", "history", "schedule", "changes"];
              const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
              if (!d) return;
              const next = order[(order.indexOf(id) + d + order.length) % order.length]!;
              setTab(next);
              document.getElementById(`tab-${next}`)?.focus();
            }}
          >
            {label}
            {extra && <span className="count">{extra}</span>}
            {id === "schedule" && scheduleOn && <span className="count on">On</span>}
            {id === "changes" && liveAgent && <span className="count on">{liveAgent.status === "waiting" ? "Needs you" : "Working"}</span>}
          </button>
        ))}
      </div>

      <div className="panel-body">
        {tab === "run" && (
          <div role="tabpanel" id="panel-run" aria-labelledby="tab-run" className="run-tab">
            {failFirst && output}
            {script.error && (
              <div className="result-box failed">
                <b className="result-title bad-text">This script can't be opened. It has a mistake in it.</b>
                <details className="tech">
                  <summary>Technical details</summary>
                  <pre className="log">{script.error}</pre>
                </details>
                {agent && (
                  <div className="row wrap after-run">
                    <button onClick={() => onEdit("ask", `This script doesn't load:\n${script.error}\n\nFind the cause and fix it.`)}>
                      Ask {short(agent.name)} to fix it
                    </button>
                    <span className="muted small">Opens a window where it works on the fix.</span>
                  </div>
                )}
              </div>
            )}

            {liveAgent && !live && (
              <p className="muted small agent-note">
                <span className={`dot ${liveAgent.status}`} aria-hidden /> {agentOf(liveAgent)} is changing this script.{" "}
                <button className="link" onClick={() => setTab("changes")}>
                  {liveAgent.status === "waiting" ? "It has a question" : "Watch"}
                </button>
              </p>
            )}
            {live ? (
              <div className="live-bar">
                <span className={`dot ${live.status}`} aria-hidden />
                <div className="grow">
                  <div className="live-status" role="status">
                    {STATUS[live.status]}
                  </div>
                  <div className="muted small">
                    Started {fmtAgo(live.startedAt)}
                    {SOURCE[live.source] ? ` · ${SOURCE[live.source]}` : ""}
                  </div>
                </div>
                <button className="stop small-btn" onClick={() => api.stop(live.id).catch((e) => setMsg({ text: e.message, tone: "bad" }))}>
                  Stop
                </button>
              </div>
            ) : (
              <>
                {prefilled && (
                  <p className="muted small prefill">
                    Using the last run's values ·{" "}
                    <button className="link" onClick={() => setValues(defaults(script.params))}>
                      Reset
                    </button>
                  </p>
                )}
                {params.length > 0 && (
                  <PresetBar api={api} script={script.id} presets={state.presets[script.id] ?? []} values={values} onPick={setValues} />
                )}
                {params.length > 0 ? (
                  <div className="run-form">
                    <ParamForm
                      params={script.params}
                      values={values}
                      invalid={invalid}
                      onChange={(v) => {
                        setValues(v);
                        if (invalid.length) setInvalid(missing(script.params, v).filter((k) => invalid.includes(k)));
                      }}
                      onSubmit={() => start()}
                    />
                  </div>
                ) : (
                  !script.error && <p className="muted small">Nothing to fill in.</p>
                )}
                <div className="actions">
                  <button ref={runButton} className="primary run-btn" onClick={() => start()} disabled={!!script.error} aria-keyshortcuts="Control+Enter" title={`Run (${MOD}+Enter)`}>
                    Run now
                  </button>
                  {missing(script.params, values).length > 0 ? (
                    <span className="muted small">
                      Fill in {missing(script.params, values).map((k) => splitUnit(labelOf(k, script.params[k]!)).name).join(", ")} first
                    </span>
                  ) : (
                    !run && <span className="muted small">{last ? `Last run: ${lastLabel(last)}` : "Not run yet"}</span>
                  )}
                </div>
              </>
            )}

            {msg && (
              <div className={`msg ${msg.tone}`} role={msg.tone === "bad" ? "alert" : "status"}>
                {msg.text}
                {msg.undo && (
                  <>
                    {" "}
                    <button
                      className="link"
                      onClick={() => {
                        msg.undo!();
                        setMsg(null);
                      }}
                    >
                      Undo
                    </button>
                  </>
                )}
              </div>
            )}

            {run && !failFirst && output}
          </div>
        )}

        {tab === "history" && (
          <div role="tabpanel" id="panel-history" aria-labelledby="tab-history">
            {histRun && (
              <>
                <button className="ib back-link hist-back" onClick={() => setHistRun(null)}>
                  <ChevronLeft size={18} aria-hidden />
                  All runs
                </button>
                {runs[histRun] ? result(runs[histRun]!, () => setHistRun(null)) : <p className="muted small">Loading…</p>}
              </>
            )}
            {!histRun && runsOnly.length === 0 && <p className="muted small">No runs yet.</p>}
            {!histRun && groupByDay(runsOnly.map((h) => runs[h.id] ?? h)).map(([day, rows]) => (
              <section key={day} className="hist-day">
                <h3>{day}</h3>
                <ul className="hist">
                  {collapseRepeats(rows).map(({ run: h, count, since }, i, all) => {
                    const err = h.status === "failed" && h.error ? (friendlyError(h.error) ?? plainError(h.error)) : "";
                    // Values only where they change from the row above.
                    const vals = agentOf(h) ? String(h.params.task ?? "") : fmtParams(h.params, script.params);
                    const prevVals = i > 0 ? fmtParams(all[i - 1]!.run.params, script.params) : null;
                    return (
                      <li key={h.id}>
                        <button
                          className="hist-row"
                          onClick={() => setHistRun(h.id)}
                        >
                          <span className={`dot ${h.status}`} aria-hidden />
                          <span className="hist-main">
                            <span className="hist-line">
                              <span className="hist-status">
                                {runLabel(h)}
                                {count > 1 && ` ${count} times`}
                              </span>
                              <span className="hist-meta">
                                {count > 1 && since ? `${clock(since)} – ` : ""}
                                {clock(h.startedAt)}
                                {/* Only durations people care about: a minute or more. */}
                                {count === 1 && h.endedAt && h.endedAt - h.startedAt >= 60_000 ? ` · took ${fmtDur(h.endedAt - h.startedAt)}` : ""}
                                {SOURCE[h.source] ? ` · ${SOURCE[h.source]}` : ""}
                              </span>
                            </span>
                            {(err || (vals && vals !== prevVals)) && <span className="hist-params">{err || vals}</span>}
                          </span>
                          <ChevronRight size={16} className="hist-chev" aria-hidden />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}

        {tab === "changes" && (
          <div role="tabpanel" id="panel-changes" aria-labelledby="tab-changes">
            {liveAgent && (
              <section className="run-output" aria-label="Change in progress">
                <div className="live-bar">
                  <span className={`dot ${liveAgent.status}`} aria-hidden />
                  <div className="grow">
                    <div className="live-status" role="status">
                      {liveAgent.status === "waiting" ? `${agentOf(liveAgent)} has a question` : `${agentOf(liveAgent)} is changing this script`}
                    </div>
                    <div className="muted small">
                      Started {fmtAgo(liveAgent.startedAt)}
                    </div>
                  </div>
                  <button className="stop small-btn" onClick={() => api.stop(liveAgent.id).catch((e) => setMsg({ text: e.message, tone: "bad" }))}>
                    Stop
                  </button>
                </div>
                <div className="chat-you">{String(liveAgent.params.task ?? "")}</div>
                <Transcript run={liveAgent} onAnswer={(id, v) => api.answer(liveAgent.id, id, v).catch((e) => setMsg({ text: e.message, tone: "bad" }))} />
              </section>
            )}
            {changeRun ? (
              <>
                <button className="ib back-link hist-back" onClick={() => setChangeRun(null)}>
                  <ChevronLeft size={18} aria-hidden />
                  All changes
                </button>
                {runs[changeRun] ? result(runs[changeRun]!, () => setChangeRun(null)) : <p className="muted small">Loading…</p>}
              </>
            ) : (
              <>
                {!liveAgent && changes.length === 0 && (
                  <p className="muted small">{agent ? "No changes yet. Describe one in the box below." : "No changes yet."}</p>
                )}
                {changes.length > 0 && (
                  <ul className="hist">
                    {changes.map((h) => (
                      <li key={h.id}>
                        <button className="hist-row" onClick={() => setChangeRun(h.id)}>
                          <span className={`dot ${h.status}`} aria-hidden />
                          <span className="hist-main">
                            <span className="hist-line">
                              <span className="hist-status">{runLabel(h)}</span>
                              <span className="hist-meta">{fmtAgo(h.startedAt)}</span>
                            </span>
                            <span className="hist-params">{String(h.params.task ?? "")}</span>
                          </span>
                          <ChevronRight size={16} className="hist-chev" aria-hidden />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        )}

        {tab === "schedule" && (
          <SchedulePanel
            key={`${schedule?.enabled}:${schedule?.every}:${JSON.stringify(schedule?.params)}`}
            api={api}
            script={script}
            schedule={schedule}
            last={schedLast}
            values={values}
            atStartup={state.startup.includes(script.id)}
            onMissing={(keys) => {
              setTab("run");
              setInvalid(keys);
              requestAnimationFrame(() => document.getElementById(fieldId(keys[0]!))?.focus());
            }}
            onShowRun={(id) => {
              setShownRun(id);
              setTab("run");
            }}
          />
        )}
      </div>

      {/* Change it by saying what should be different: the quickest way to tweak a script. */}
      {agent && !liveAgent && (
        <form
          className="ask-bar"
          onSubmit={async (e) => {
            e.preventDefault();
            const what = change.trim();
            if (!what || asking) return;
            setAsking(true);
            try {
              await api.editWith(script.id, agent.id, what);
              setChange("");
              setChangeRun(null);
              setTab("changes");
            } catch (err: any) {
              setMsg({ text: err.message, tone: "bad" });
            } finally {
              setAsking(false);
            }
          }}
        >
          <textarea
            rows={1}
            value={change}
            aria-label={`Ask ${short(agent.name)} to change this script`}
            placeholder={`Ask ${short(agent.name)} to change it…`}
            onChange={(e) => {
              setChange(e.target.value);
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
          <button className="primary send-btn" type="submit" disabled={!change.trim() || asking} aria-label="Send" title="Send (Enter)">
            <ArrowUp size={17} />
          </button>
        </form>
      )}
    </aside>
  );
}

/** Runs grouped under "Today", "Yesterday" or the date, newest first. */
function groupByDay<T extends { startedAt: number }>(list: T[]): [string, T[]][] {
  const out: [string, T[]][] = [];
  const today = new Date().setHours(0, 0, 0, 0);
  for (const r of list) {
    const d = new Date(r.startedAt).setHours(0, 0, 0, 0);
    const label = d === today ? "Today" : d === today - 86_400_000 ? "Yesterday" : new Date(r.startedAt).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
    const last = out[out.length - 1];
    if (last && last[0] === label) last[1].push(r);
    else out.push([label, [r]]);
  }
  return out;
}

/** "Claude Code" -> "Claude", "Gemini CLI" -> "Gemini": the assistant, not the tool. */
const short = (name: string) => name.replace(/\s+(Code|CLI)$/i, "");

const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** Back-to-back runs that ended the same way, from the same place with the same values, become one row: "Failed 7 times". */
function collapseRepeats<T extends RunSummary>(rows: T[]): { run: T; count: number; since: number | null }[] {
  const out: { run: T; count: number; since: number | null }[] = [];
  for (const r of rows) {
    const prev = out[out.length - 1];
    const same = prev && r.source === prev.run.source && r.status === prev.run.status && JSON.stringify(r.params) === JSON.stringify(prev.run.params);
    if (same && !isLive(r) && !isLive(prev.run)) {
      prev.count++;
      prev.since = r.startedAt;
    } else out.push({ run: r, count: 1, since: null });
  }
  return out;
}

/** "Done", or for an agent's work "Changed by Claude" / "Claude couldn't finish". */
function runLabel(r: RunSummary) {
  const a = agentOf(r);
  if (!a) return STATUS[r.status];
  if (r.status === "ok") return `Changed by ${a}`;
  if (r.status === "failed") return `${a} couldn't finish`;
  return STATUS[r.status];
}

/** The run failed on a value typed in the form (the script said so), not on the script. */
function inputError(r: RunDetail) {
  return r.events.some((e) => e.t === "err" && /(^|\n)(error: )?InputError: /i.test((e as { text: string }).text));
}
