import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { ArrowUp, ChevronDown, ChevronRight } from "lucide-react";
import type { Api, Harness } from "./api";
import { Dialog, preferredHarness, store } from "./Dialogs";
import { MOD } from "./fmt";
import { resolveImport } from "./importPath";

const CodeEditor = lazy(() => import("./CodeEditor"));

type Buffer = { text: string; saved: string } | { text: null; reason: string };
type Folder = { dirs: string[]; files: string[] };

/** "src/scripts/a.ts" -> every folder's children, folders and files sorted by name. */
function treeOf(paths: string[]): Map<string, Folder> {
  const tree = new Map<string, Folder>([["", { dirs: [], files: [] }]]);
  for (const p of paths) {
    const parts = p.split("/");
    let dir = "";
    for (const part of parts.slice(0, -1)) {
      const sub = dir ? `${dir}/${part}` : part;
      if (!tree.has(sub)) {
        tree.set(sub, { dirs: [], files: [] });
        tree.get(dir)!.dirs.push(sub);
      }
      dir = sub;
    }
    tree.get(dir)!.files.push(p);
  }
  const name = (p: string) => p.slice(p.lastIndexOf("/") + 1).toLowerCase();
  for (const f of tree.values()) {
    f.dirs.sort((a, b) => name(a).localeCompare(name(b)));
    f.files.sort((a, b) => name(a).localeCompare(name(b)));
  }
  return tree;
}

/** "src/scripts/a.ts" -> ["src", "src/scripts"]. */
const foldersOf = (path: string) => path.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"));

/**
 * Edit a script on one screen: describe a change for an AI agent to make (in the background,
 * shown in the script's panel), or change its package's files yourself in the editor below.
 */
export function EditScriptDialog({
  api,
  script,
  harnesses,
  initial = "",
  onClose,
  onStarted,
  onSaved,
}: {
  api: Api;
  script: { id: string; name: string };
  harnesses: Harness[];
  /** A change already described (e.g. "This run failed… fix it"). */
  initial?: string;
  onClose: () => void;
  /** An agent started on it (its run id). */
  onStarted: (run: string) => void;
  onSaved?: () => void;
}) {
  const [what, setWhat] = useState(initial);
  const [harness, setHarness] = useState(preferredHarness(harnesses)?.id ?? "");
  const agent = harnesses.find((h) => h.id === harness) ?? harnesses[0];
  const [pkg, setPkg] = useState<{ name: string; files: string[] } | null>(null);
  const [bufs, setBufs] = useState<Record<string, Buffer>>({});
  const [active, setActive] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null);
  const [askDiscard, setAskDiscard] = useState(false);
  const dirty = Object.entries(bufs).filter(([, b]) => b.text !== null && b.text !== b.saved).map(([p]) => p);
  const fileSet = useMemo(() => new Set(pkg?.files ?? []), [pkg]);
  const tree = useMemo(() => treeOf(pkg?.files ?? []), [pkg]);

  const show = async (path: string) => {
    setMsg(null);
    setOpen((o) => new Set([...o, ...foldersOf(path)]));
    if (!bufs[path]) {
      try {
        const r = await api.readFile(script.id, path);
        const buf: Buffer = r.text === null ? { text: null, reason: r.reason ?? "This file can't be shown here." } : { text: r.text, saved: r.text };
        setBufs((b) => (b[path] ? b : { ...b, [path]: buf }));
      } catch (e: any) {
        return setMsg({ text: e.message, bad: true });
      }
    }
    setActive(path);
  };

  useEffect(() => {
    api
      .packageFiles(script.id)
      .then((r) => {
        const files = r.files.map((f) => f.path);
        setPkg({ name: r.package, files });
        // A small package opens fully; a big one only down to the script's own file.
        setOpen(new Set(files.length <= 40 ? [...treeOf(files).keys()] : foldersOf(r.main)));
        return show(r.main);
      })
      .catch((e) => setMsg({ text: e.message, bad: true }));
  }, []);

  /** Saves every changed file; says whether the script still loads. */
  const save = async () => {
    if (!dirty.length || busy) return true;
    setBusy(true);
    try {
      let error: string | null = null;
      for (const path of dirty) {
        const b = bufs[path] as { text: string; saved: string };
        error = (await api.writeFile(script.id, path, b.text)).error;
        setBufs((all) => ({ ...all, [path]: { ...(all[path] as { text: string }), saved: b.text } }));
      }
      setMsg(error ? { text: `Saved, but it doesn't load: ${error}`, bad: true } : { text: "Saved.", bad: false });
      onSaved?.();
      return true;
    } catch (e: any) {
      setMsg({ text: e.message, bad: true });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const ask = async () => {
    if (!agent || !what.trim() || busy) return;
    // The agent works on the files as saved, so edits made here go in first.
    if (!(await save())) return;
    store.setHarness(agent.id);
    setBusy(true);
    try {
      onStarted((await api.editWith(script.id, agent.id, what)).run);
    } catch (e: any) {
      setMsg({ text: e.message, bad: true });
      setBusy(false);
    }
  };

  const close = () => (dirty.length ? setAskDiscard(true) : onClose());
  const buf = active ? bufs[active] : undefined;

  const rows = (dir: string, depth: number): React.ReactNode[] => {
    const f = tree.get(dir);
    if (!f) return [];
    return [
      ...f.dirs.flatMap((d) => {
        const isOpen = open.has(d);
        return [
          <li key={d}>
            <button
              type="button"
              style={{ "--depth": depth } as React.CSSProperties}
              aria-expanded={isOpen}
              onClick={() => setOpen((o) => (o.delete(d) ? new Set(o) : new Set([...o, d])))}
            >
              {isOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
              <span className="name">{d.slice(d.lastIndexOf("/") + 1)}</span>
            </button>
          </li>,
          ...(isOpen ? rows(d, depth + 1) : []),
        ];
      }),
      ...f.files.map((p) => (
        <li key={p}>
          <button type="button" className={p === active ? "on" : ""} aria-current={p === active ? "true" : undefined} style={{ "--depth": depth } as React.CSSProperties} onClick={() => show(p)} title={p}>
            <span className="name">{p.slice(p.lastIndexOf("/") + 1)}</span>
            {dirty.includes(p) && <span className="dirty-dot" aria-label="not saved" />}
          </button>
        </li>
      )),
    ];
  };

  return (
    <Dialog title={`Edit ${script.name}`} onClose={close} wide>
      {agent ? (
        <form
          className="ask-bar edit-ask"
          onSubmit={(e) => {
            e.preventDefault();
            ask();
          }}
        >
          <textarea
            rows={1}
            value={what}
            autoFocus={!!initial}
            ref={(el) => {
              if (el && initial && !el.dataset.sized) {
                el.dataset.sized = "1";
                el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
              }
            }}
            aria-label={`Describe a change for ${agent.short} to make`}
            placeholder={`Ask ${agent.short} to change it…`}
            onChange={(e) => {
              setWhat(e.target.value);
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
          {harnesses.length > 1 && (
            <select className="agent-pick" value={agent.id} onChange={(e) => setHarness(e.target.value)} aria-label="Done by" title="Done by">
              {harnesses.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.short}
                </option>
              ))}
            </select>
          )}
          <button className="primary send-btn" type="submit" disabled={!what.trim() || busy} aria-label="Start" title="Start (Enter)">
            <ArrowUp size={17} />
          </button>
        </form>
      ) : (
        <p className="muted small edit-ask">To have changes made for you, install an AI coding agent such as Claude Code, Codex or Gemini CLI.</p>
      )}

      <div className="editor-split">
        <nav className="file-tree" aria-label={`Files of ${pkg?.name ?? "the package"}`}>
          {pkg && <ul>{rows("", 0)}</ul>}
        </nav>
        <div className="editor-pane">
          {active && (
            <div className="editor-path" title={active}>
              {active.includes("/") && <span className="muted">{active.slice(0, active.lastIndexOf("/") + 1)}</span>}
              {active.slice(active.lastIndexOf("/") + 1)}
            </div>
          )}
          {buf?.text === null ? (
            <p className="muted small editor-note">{buf.reason}</p>
          ) : !buf ? (
            <p className="muted small editor-note">{msg?.bad ? "" : "Loading…"}</p>
          ) : null}
          {/* Mounted once a text file is open, then kept: each file keeps its own undo history. */}
          {Object.values(bufs).some((b) => b.text !== null) && (
            <div className="editor-host" hidden={buf?.text == null}>
              <Suspense fallback={<p className="muted small editor-note">Loading the editor…</p>}>
                <CodeEditor
                  path={buf?.text != null ? active! : (Object.keys(bufs).find((p) => bufs[p]!.text !== null) ?? "")}
                  value={buf?.text ?? ""}
                  autoFocus={!initial}
                  onChange={(path, text) => setBufs((b) => ({ ...b, [path]: { ...(b[path] as { saved: string }), text } }))}
                  onSave={save}
                  resolve={(from, spec) => resolveImport(from, spec, fileSet)}
                  onOpen={show}
                />
              </Suspense>
            </div>
          )}
        </div>
      </div>

      {askDiscard ? (
        <div className="row wrap end dialog-actions">
          <span className="grow">You have changes that aren't saved.</span>
          <button type="button" className="ghost" onClick={onClose}>
            Discard
          </button>
          <button type="button" className="primary" onClick={() => setAskDiscard(false)}>
            Keep editing
          </button>
        </div>
      ) : (
        <div className="row wrap end dialog-actions">
          {msg ? (
            <span className={`msg grow ${msg.bad ? "bad" : "note"}`} role="status">
              {msg.text}
            </span>
          ) : (
            <span className="muted small grow">
              {MOD}+S saves · {MOD}+click an import to open it
            </span>
          )}
          <button type="button" className="ghost" onClick={close}>
            {dirty.length ? "Cancel" : "Close"}
          </button>
          <button type="button" className="primary" disabled={!dirty.length || busy} onClick={save}>
            {busy ? "Saving…" : dirty.length > 1 ? `Save ${dirty.length} files` : "Save"}
          </button>
        </div>
      )}
    </Dialog>
  );
}
