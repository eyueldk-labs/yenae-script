import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppWindow, ArrowUpRight, Clock, Ellipsis, ExternalLink, Eye, FileCode, FolderOpen, LoaderCircle, MessageCircleQuestion, Pencil, Play, Settings2, Square, TextCursorInput, Trash2 } from "lucide-react";
import { isRemote, type Api, type ParamSpec, type RunDetail, type RunSummary, type Script, type ScriptWindow, type State } from "./api";
import { Glyph, hueOf } from "./icons";
import { Menu, type MenuEntry } from "./Menu";
import { fmtValue, labelOf, missing, splitUnit, startValues } from "./Form";
import { fmtAgo, fmtEvery, fmtEveryShort, lastLabel, isLive } from "./fmt";

type Badge = { kind: "failed" | "waiting" | "running" | "error"; text: string } | null;


/** What a card's status says, most urgent first. */
export function badgeOf(script: Script, state: State, runs: Record<string, RunDetail>): Badge {
  const live = Object.values(runs).find((r) => r.script === script.id && isLive(r));
  if (live?.status === "waiting") return { kind: "waiting", text: "Needs your answer" };
  if (live?.stopping) return { kind: "running", text: "Stopping…" };
  if (live) return { kind: "running", text: live.source === "agent" ? `${live.params.agent ?? "AI"} is writing it` : state.alwaysOn.includes(script.id) ? "Always on" : "Running" };
  if (state.alwaysOn.includes(script.id) && !script.error) return { kind: "running", text: "Always on · starting again" };
  const sched = state.schedules.find((s) => s.script === script.id && s.enabled);
  const last = sched?.last ? (runs[sched.last.id] ?? sched.last) : null;
  if (last?.status === "failed") return { kind: "failed", text: `Failed ${fmtAgo(last.endedAt ?? last.startedAt)}` };
  if (script.error) return { kind: "error", text: "Can't be opened" };
  return null;
}

/** Scripts grouped by their package, packages by name; scripts keep their package's order. */
export function packagesOf(state: Pick<State, "scripts" | "projects">) {
  const name = new Map(state.projects.map((p) => [p.id, p.name]));
  const by = new Map<string, Script[]>();
  for (const s of state.scripts) by.set(s.project, [...(by.get(s.project) ?? []), s]);
  return [...by]
    .map(([id, scripts]) => ({ id, name: name.get(id) ?? id, scripts }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id));
}

export function Home({
  api,
  state,
  runs,
  selected,
  onOpen,
  onRun,
  onEdit,
  onRename,
  onRenamePackage,
  onDelete,
  onError,
  onWindow,
  query,
  onClearSearch,
}: {
  api: Api;
  state: State;
  runs: Record<string, RunDetail>;
  selected: string | null;
  onOpen: (id: string, focus: boolean, run?: string) => void;
  onRun: (id: string) => void;
  onEdit: (id: string) => void;
  onRename: (id: string) => void;
  onRenamePackage: (id: string) => void;
  onDelete: (id: string) => void;
  onError: (e: Error) => void;
  /** Shows one of a script's windows. */
  onWindow: (w: ScriptWindow) => void;
  query: string;
  onClearSearch: () => void;
}) {
  const byId = useMemo(() => new Map(state.scripts.map((s) => [s.id, s])), [state.scripts]);
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null);

  const packages = useMemo(() => packagesOf(state), [state.scripts, state.projects]);
  const pkgOf = useMemo(() => new Map(packages.flatMap((p) => p.scripts.map((s) => [s.id, p] as const))), [packages]);
  // "in Photo tools" for a script that shares its package with others.
  const pkgName = (id: string) => {
    const p = pkgOf.get(id);
    return p && p.scripts.length > 1 ? p.name : undefined;
  };

  const badge = (s: Script) => badgeOf(s, state, runs);
  const last = (id: string): RunSummary | null => {
    const r = state.lastRuns[id];
    return r ? (runs[r.id] ?? r) : null;
  };
  // ---- search: every script, flat ----
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const results = useMemo(() => {
    if (!words.length) return [];
    return state.scripts.filter((s) => {
      const hay = [s.name, s.description ?? "", s.id, pkgOf.get(s.id)?.name ?? "", ...Object.entries(s.params).map(([k, p]) => labelOf(k, p))].join(" ").toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [query, state.scripts, pkgOf]);

  // ---- context menu ----
  const scriptMenu = (id: string): MenuEntry[] => {
    const s = byId.get(id)!;
    return [
      { label: "Open", icon: ExternalLink, onSelect: () => onOpen(id, true) },
      { label: state.lastRuns[id] ? "Run again" : "Run", icon: Play, hint: Object.keys(s.params).length ? "same values" : "", onSelect: () => onRun(id), disabled: !!s.error },
      { label: "Edit…", icon: Pencil, onSelect: () => onEdit(id) },
      { label: "Rename…", icon: TextCursorInput, onSelect: () => onRename(id), disabled: !!s.error },
      "separator",
      // These open on the computer itself.
      ...(isRemote()
        ? []
        : ([
            { label: "Show in folder", icon: FolderOpen, onSelect: () => api.reveal(id).catch(() => {}) },
            { heading: "For developers" },
            { label: "Open file", icon: FileCode, onSelect: () => api.open(id).catch(() => {}) },
            "separator",
          ] satisfies MenuEntry[])),
      { label: "Delete…", icon: Trash2, danger: true, onSelect: () => onDelete(id) },
    ];
  };

  // ---- cards ----
  const card = (id: string, where: string, meta?: string) => {
    const s = byId.get(id);
    if (!s) return null;
    const b = badge(s);
    const sched = state.schedules.find((x) => x.script === id && x.enabled);
    const live = Object.values(runs).find((r) => r.script === id && isLive(r));
    // What it will really run with: the form's values (last run or last typed).
    const values = startValues(s, state.lastRuns[id]).values;
    return (
      // One big button opens the script; what you can do with it sits in the corner, and its
      // windows in a tray at the bottom.
      <div
        key={`${where}:${id}`}
        className={`card ${selected === id ? "sel" : ""}`}
        style={{ viewTransitionName: where === "results" ? undefined : `c-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}` }}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, id });
        }}
      >
        <div className="card-body">
          <button
            className="card-main"
            data-tile
            data-id={id}
            data-where={where}
            aria-label={[s.name, b?.text, sched ? `runs ${fmtEvery(sched.every)}` : ""].filter(Boolean).join(", ")}
            aria-description={s.description}
            aria-current={selected === id ? "true" : undefined}
            onClick={(e) => onOpen(id, e.detail === 0)}
            onKeyDown={(e) => {
              if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                e.preventDefault();
                const r = e.currentTarget.getBoundingClientRect();
                setMenu({ x: r.left + 20, y: r.bottom, id });
              } else tileKeys(e);
            }}
          >
            <span className={`tile-icon hue-${hueOf(s.id)}`}>
              <Glyph script={s} size={18} />
            </span>
            <span className="card-name">{s.name}</span>
            <span className="card-sub">{[meta, s.description ?? asksFor(s)].filter(Boolean).join(" · ")}</span>
            <CardStatus script={s} values={values} last={last(id)} every={sched?.every} badge={b} />
          </button>
          <div className="card-actions">
            <button
              className="ib more-btn"
              title="More"
              aria-label={`More for ${s.name}`}
              aria-haspopup="menu"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setMenu({ x: r.right - 200, y: r.bottom + 4, id });
              }}
            >
              <Ellipsis size={16} aria-hidden />
            </button>
            <CardAction
              script={s}
              live={live}
              alwaysOn={state.alwaysOn.includes(id)}
              values={values}
              onRun={() => onRun(id)}
              onStop={(run) => api.stop(run).catch(onError)}
              onShow={(run) => onOpen(id, true, run)}
            />
          </div>
        </div>
        {!!live?.windows?.length && (
          <ul className="card-windows" aria-label={`Windows of ${s.name}`}>
            {live.windows.map((w) => (
              <li key={w.label}>
                <WindowButton window={w} onShow={() => onWindow(w)} />
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  };

  // Arrow keys move to the nearest tile in that direction, across sections.
  const root = useRef<HTMLDivElement>(null);
  const tileKeys = (e: React.KeyboardEvent) => {
    const dir = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[e.key];
    if (!dir) return;
    const from = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const cx = from.left + from.width / 2, cy = from.top + from.height / 2;
    let best: HTMLElement | null = null;
    let bestScore = Infinity;
    for (const t of document.querySelectorAll<HTMLElement>(".home [data-tile]")) {
      if (t === e.currentTarget) continue;
      const r = t.getBoundingClientRect();
      const dx = r.left + r.width / 2 - cx, dy = r.top + r.height / 2 - cy;
      const along = dx * dir[0]! + dy * dir[1]!;
      if (along <= 4) continue;
      const across = Math.abs(dir[0] ? dy : dx);
      // Stay in the row (or column) when there is something there; otherwise the nearest.
      const score = along + across * 3;
      if (score < bestScore) {
        bestScore = score;
        best = t;
      }
    }
    e.preventDefault();
    if (best) best.focus();
    else if (e.key === "ArrowUp") document.querySelector<HTMLElement>(".search input")?.focus();
  };

  // ---- views ----
  const noScripts = state.scripts.length === 0;
  const cols = useColumns(root);

  // What is on comes first; then packages of two or more, and the single scripts together.
  const on = useOnNow(state, runs);
  const several = (p: { scripts: Script[] }) => p.scripts.length > 1;
  const off = (scripts: Script[]) => scripts.filter((s) => !on.has(s.id));
  const groups = packages.filter(several).map((p) => ({ ...p, scripts: off(p.scripts) }));
  const sections = [
    { id: "@on", name: "On now", scripts: [...on].map((id) => byId.get(id)!) },
    ...groups,
    { id: "@other", name: groups.length || on.size ? "Other scripts" : "Scripts", scripts: off(packages.filter((p) => !several(p)).flatMap((p) => p.scripts)) },
  ].filter((s) => s.scripts.length);

  return (
    <div ref={root} className="home">
      {noScripts ? (
        <div className="empty">
          <p>No scripts yet.</p>
          <p className="muted small">Press New script and describe what you want; your coding agent writes it.</p>
        </div>
      ) : words.length ? (
        <section aria-label="Search results">
          <h2 className="pack-name">
            {results.length} result{results.length === 1 ? "" : "s"}
          </h2>
          {results.length === 0 ? (
            <div className="no-results">
              <p>Nothing matches “{query}”.</p>
              <button onClick={onClearSearch}>Clear search</button>
            </div>
          ) : (
            <div className="tiles" data-tiles>
              {results.map((s) => card(s.id, "results", pkgName(s.id) ? `in ${pkgName(s.id)}` : undefined))}
            </div>
          )}
        </section>
      ) : (
        // Sections share one grid: each takes as many columns as it has scripts (up to a full
        // row), so small ones sit side by side instead of a row each. What is on has its own row.
        <div className="packs" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
          {sections.map((p) => {
            const span = p.id === "@on" ? cols : Math.min(p.scripts.length, cols);
            return (
              <section key={p.id} className="pack" aria-label={p.name} style={{ gridColumn: `span ${span}` }}>
                <div className="pack-head">
                  <h2 className="pack-name">{p.name}</h2>
                  {!p.id.startsWith("@") && (
                    <button className="ib" title="Rename package" aria-label={`Rename the package ${p.name}`} onClick={() => onRenamePackage(p.id)}>
                      <Pencil size={14} aria-hidden />
                    </button>
                  )}
                </div>
                <div className="tiles" data-tiles style={{ gridTemplateColumns: `repeat(${span}, minmax(0, 1fr))` }}>
                  {p.scripts.map((s) => card(s.id, "home"))}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {menu && (
        <Menu
          x={menu.x}
          y={menu.y}
          label="Script"
          items={scriptMenu(menu.id)}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

/** A run counts as "on" once it has lasted this long, so quick ones don't make cards jump about. */
const ON_AFTER = 3000;

/** Scripts that are on: kept on, waiting for an answer, with a window open, or running for a while. */
function useOnNow(state: State, runs: Record<string, RunDetail>) {
  const [, again] = useState(0);
  const known = new Set(state.scripts.map((s) => s.id));
  const live = Object.values(runs).filter((r) => isLive(r) && known.has(r.script));
  // Look again when the next one has lasted long enough.
  const due = Math.min(...live.map((r) => r.startedAt + ON_AFTER).filter((t) => t > Date.now()));
  useEffect(() => {
    if (!Number.isFinite(due)) return;
    const t = setTimeout(() => again((n) => n + 1), due - Date.now() + 50);
    return () => clearTimeout(t);
  }, [due]);
  // Those waiting for an answer come first.
  return new Set([
    ...live.filter((r) => r.status === "waiting").map((r) => r.script),
    ...state.alwaysOn.filter((id) => known.has(id)),
    ...live.filter((r) => r.windows?.length || Date.now() - r.startedAt >= ON_AFTER).map((r) => r.script),
  ]);
}

/** One of a script's windows: click to bring it to the front (or back, if it was hidden). */
export function WindowButton({ window: w, onShow }: { window: ScriptWindow; onShow: () => void }) {
  const remote = isRemote();
  // An address on the computer itself leads nowhere from here.
  const there = remote && !!w.url && /^https?:\/\/(localhost|127\.|\[::1\])/i.test(w.url);
  const note = there ? "On your computer" : w.hidden ? "Hidden" : w.away && !remote ? "On another device" : null;
  const does = remote ? "Open it here" : w.hidden ? "Hidden, still running. Click to show it." : w.away ? "Started on another device. Click to show it here." : "Bring it to the front";
  return (
    <button className="win-btn" title={there ? "This one only opens on your computer." : does} disabled={there} onClick={onShow}>
      <AppWindow size={15} aria-hidden />
      <span className="win-title">{w.title}</span>
      {note && <span className="win-hidden">{note}</span>}
      <ArrowUpRight size={15} className="win-go" aria-hidden />
    </button>
  );
}

/** Stops a script. Says so from the click until it has ended, and can't be pressed twice. */
export function StopButton({ run, label, title, onStop }: { run: RunDetail; label?: string; title?: string; onStop: () => void }) {
  return (
    <button className="act stop" aria-label={run.stopping ? undefined : label} title={run.stopping ? undefined : title} disabled={run.stopping} onClick={onStop}>
      {run.stopping ? <LoaderCircle size={13} className="spin" aria-hidden /> : <Square size={11} fill="currentColor" aria-hidden />}
      {run.stopping ? "Stopping…" : "Stop"}
    </button>
  );
}

/** The one thing to do with a script now, coloured by what it does: green runs, red stops, amber needs you. */
function CardAction({
  script,
  live,
  alwaysOn,
  values,
  onRun,
  onStop,
  onShow,
}: {
  script: Script;
  live?: RunDetail;
  alwaysOn: boolean;
  values: Record<string, unknown>;
  onRun: () => void;
  onStop: (run: string) => void;
  onShow: (run?: string) => void;
}) {
  if (live?.status === "waiting")
    return (
      <button className="act answer" aria-label={`Answer ${script.name}`} onClick={() => onShow(live.id)}>
        <MessageCircleQuestion size={14} aria-hidden /> Answer
      </button>
    );
  if (live?.source === "agent")
    return (
      <button className="act open" aria-label={`Watch the change to ${script.name}`} onClick={() => onShow(live.id)}>
        <Eye size={14} aria-hidden /> Watch
      </button>
    );
  if (live)
    return (
      <StopButton run={live} label={`Stop ${script.name}`} title={alwaysOn ? "Stop, and turn off Always on" : "Stop"} onStop={() => onStop(live.id)} />
    );
  if (script.error) return null;
  if (missing(script.params, values).length)
    return (
      <button className="act open" aria-label={`Set up ${script.name}`} onClick={() => onShow()}>
        <Settings2 size={14} aria-hidden /> Set up
      </button>
    );
  const using = Object.entries(script.params)
    .map(([k, p]) => ({ name: labelOf(k, p), value: shortValue(p, values[k]) }))
    .filter((x) => x.value)
    .map((x) => `${x.name}: ${x.value}`);
  return (
    <button className="act run" aria-label={`Run ${script.name}`} title={using.length ? `Run with ${using.join(", ")}` : "Run"} onClick={onRun}>
      <Play size={12} fill="currentColor" aria-hidden /> Run
    </button>
  );
}

/** How many card columns fit in the catalog's width (the same sum CSS auto-fill would do). */
function useColumns(root: React.RefObject<HTMLDivElement | null>) {
  const [cols, setCols] = useState(3);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      const css = getComputedStyle(el);
      const width = el.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
      const min = parseFloat(css.getPropertyValue("--card-min")) || 220;
      const gap = parseFloat(css.getPropertyValue("--card-gap")) || 14;
      setCols(Math.max(1, Math.floor((width + gap) / (min + gap))));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [root]);
  return cols;
}

/** A value in a few characters: a web address reads as the file or site it points at ("missing.zip"). */
function shortValue(spec: ParamSpec, value: unknown) {
  if (value === undefined || value === "" || value === null) return "";
  if (spec.kind === "boolean") return value ? "on" : "off";
  if (typeof value === "string" && /^https?:\/\//.test(value)) {
    try {
      const u = new URL(value);
      return u.pathname.split("/").filter(Boolean).at(-1) ?? u.host;
    } catch {}
  }
  return fmtValue(spec, value);
}

/** "Asks for Folder and Pattern", for a script with no description. */
function asksFor(s: Script) {
  const names = Object.entries(s.params).map(([k, p]) => labelOf(k, p));
  if (!names.length) return "No inputs needed";
  return `Asks for ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`}`;
}

/** The last line of a card: how it is doing, and its schedule. */
function CardStatus({ script, values, last, every, badge }: { script: Script; values: Record<string, unknown>; last: RunSummary | null; every?: string; badge: Badge }) {
  const unset = missing(script.params, values);
  const done = last && !isLive(last) ? last : null;
  const status = badge
    ? { kind: badge.kind === "error" ? "failed" : badge.kind, text: badge.text }
    : unset.length
      ? { kind: "idle", text: `Needs ${unset.map((k) => splitUnit(labelOf(k, script.params[k]!)).name).join(", ")}` }
      : done
        ? { kind: done.status === "stopped" ? "idle" : done.status, text: lastLabel(done) }
        : { kind: "idle", text: "Not run yet" };
  return (
    <span className={`card-last status-${status.kind} ${done && Date.now() - (done.endedAt ?? 0) < 8000 ? "fresh" : ""}`} key={done?.id}>
      <span className={`dot ${status.kind}`} aria-hidden />
      <span className="card-status" title={done ? new Date(done.startedAt).toLocaleString() : undefined}>
        {status.text}
      </span>
      {every && (
        <span className="every-tag" title={`Runs ${fmtEvery(every)}`}>
          <Clock size={12} aria-hidden />
          <span className="every-text">{fmtEveryShort(every)}</span>
        </span>
      )}
    </span>
  );
}

/** Needs-you list for the top bar: questions waiting, schedules failing, scripts running. */
export function attentionOf(state: State, runs: Record<string, RunDetail>) {
  const name = (id: string) => (id === "@chat" ? "AI" : (state.scripts.find((s) => s.id === id)?.name ?? id));
  const live = Object.values(runs).filter(isLive);
  // One entry per script: its newest waiting run.
  const waitingRuns = live.filter((r) => r.status === "waiting").sort((a, b) => b.startedAt - a.startedAt).filter((r, i, all) => all.findIndex((x) => x.script === r.script) === i);
  const waiting = waitingRuns.map((r) => ({ id: r.script, run: r.id, name: name(r.script), text: r.pendingAsk?.request.message ?? "Waiting for you", when: "", every: undefined as string | undefined, kind: "waiting" as const }));
  const failing = state.schedules
    .filter((s) => s.enabled && state.scripts.some((x) => x.id === s.script))
    .map((s) => ({ s, last: s.last ? (runs[s.last.id] ?? s.last) : null }))
    .filter((x) => x.last?.status === "failed")
    .map((x) => ({ id: x.s.script, run: x.last!.id, name: name(x.s.script), text: "", when: fmtAgo(x.last!.endedAt ?? x.last!.startedAt), every: x.s.every, kind: "failed" as const }));
  const running = live.filter((r) => r.status === "running").map((r) => ({ id: r.script, run: r.id, name: name(r.script), text: "Running", kind: "running" as const }));
  return { needs: [...waiting, ...failing], running };
}

