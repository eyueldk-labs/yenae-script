import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, Plus, RefreshCw, Sparkles, Trash2, X } from "lucide-react";
import { isRemote, isTauri, type Api, type State } from "./api";
import { PathField } from "./PathField";
import { applyUpdate, checkUpdates, noteLines, useUpdateStatus } from "./updates";
import { AiConnect } from "./AiConnect";
import { RemoteAccess } from "./Remote";

import { AgentFields, rememberPick, savedPick } from "./AgentPicker";

let openDialogs = 0;
/** True while a dialog is open, so page-level shortcuts stand down. */
export const modalOpen = () => openDialogs > 0;
/** Menus and popovers hold the page's shortcuts too; call the result to release. */
export function holdModal() {
  openDialogs++;
  let held = true;
  return () => {
    if (held) openDialogs--;
    held = false;
  };
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const close = useRef(onClose);
  close.current = onClose;

  // Read during the first render: by the time effects run, autoFocus has already moved focus.
  const [before] = useState(() => document.activeElement as HTMLElement | null);

  useEffect(() => {
    openDialogs++;
    const el = box.current!;
    // React's autoFocus has already run for a field that asked for it; otherwise take the first control.
    if (!el.contains(document.activeElement)) (el.querySelector<HTMLElement>(FOCUSABLE) ?? el).focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      openDialogs--;
      window.removeEventListener("keydown", onKey);
      if (before?.isConnected) before.focus();
    };
  }, []);

  // Keep Tab inside the dialog.
  const trap = (e: React.KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const items = [...box.current!.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
    if (!items.length) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (e.shiftKey && (document.activeElement === first || document.activeElement === box.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} className={`dialog ${wide ? "wide" : ""}`} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} onKeyDown={trap}>
        <div className="dialog-head">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="ib" aria-label="Close" title="Close (Esc)" onClick={() => close.current()}>
            <X size={17} aria-hidden />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function NewScriptDialog({
  api,
  state,
  onClose,
  onCreated,
}: {
  api: Api;
  state: State;
  onClose: () => void;
  /** `written`: an agent is writing it (shown on the script's Changes). */
  onCreated: (id: string, written: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [what, setWhat] = useState("");
  const [pick, setPick] = useState(savedPick(state.harnesses));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const agent = pick && state.harnesses.find((h) => h.id === pick.harness);
  // The file name follows the name unless the user typed one under "More options".
  const fileName = name.trim();

  const create = async () => {
    setBusy(true);
    setErr(null);
    try {
      if (pick) rememberPick(pick);
      // A package of its own, named after it.
      const { id, run } = await api.newScript(fileName, what, pick);
      onCreated(id, !!run);
    } catch (e: any) {
      setErr(e.message);
      setBusy(false);
    }
  };

  return (
    <Dialog title="New script" onClose={onClose}>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          create();
        }}
      >
        <div className="field">
          <label htmlFor="ns-name">Name</label>
          <input id="ns-name" placeholder="e.g. Back up my notes" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </div>
        <div className="field">
          <label htmlFor="ns-what">What should it do?</label>
          <textarea
            id="ns-what"
            rows={4}
            placeholder="e.g. Copy my Notes folder to the backup drive and keep the last 10 copies."
            value={what}
            onChange={(e) => setWhat(e.target.value)}
          />
          {agent ? (
            <div className="hint">AI writes it for you, right here. It takes a minute or two, and you can watch it work.</div>
          ) : (
            state.harnesses.length === 0 && (
              <div className="hint">This makes an empty script. Install an AI coding agent such as Claude Code, Codex or Grok Build to have one written for you.</div>
            )
          )}
        </div>
        <details className="more">
          <summary>More options</summary>
          <div className="form">
            {state.harnesses.length > 0 && (
              <AgentFields api={api} harnesses={state.harnesses} pick={pick} onChange={setPick} none="Nobody (I'll write it myself)" idPrefix="ns" />
            )}
          </div>
        </details>
        {err && (
          <div className="msg bad" role="alert">
            {err}
          </div>
        )}
        <div className="row wrap end dialog-actions">
          {!busy && (!fileName || (!!agent && !what.trim())) && (
            <span className="muted small grow">{!fileName ? "Add a name to continue." : "Say what it should do to continue."}</span>
          )}
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || !fileName || (!!agent && !what.trim())}>
            {agent ? <Sparkles size={15} aria-hidden /> : <Plus size={15} aria-hidden />}
            {busy ? "Creating…" : "Create script"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function RenameDialog({ what, name, onClose, onRename }: { what: "script" | "package"; name: string; onClose: () => void; onRename: (name: string) => Promise<unknown> }) {
  const [to, setTo] = useState(name);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    if (busy || !to.trim()) return;
    if (to.trim() === name) return onClose();
    setBusy(true);
    setErr(null);
    try {
      await onRename(to);
      onClose();
    } catch (e: any) {
      setErr(e.message);
      setBusy(false);
    }
  };
  return (
    <Dialog title={`Rename ${what}`} onClose={onClose}>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <div className="field">
          <label htmlFor="rename-to">Name</label>
          <input id="rename-to" value={to} maxLength={80} onChange={(e) => setTo(e.target.value)} onFocus={(e) => e.target.select()} autoFocus />
          <div className="hint">{what === "script" ? "Its history, schedule and settings stay." : "Its scripts keep their history, schedules and settings."}</div>
        </div>
        {err && (
          <div className="msg bad" role="alert">
            {err}
          </div>
        )}
        <div className="row wrap end dialog-actions">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || !to.trim()}>
            {busy ? "Renaming…" : "Rename"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function ConfirmDeleteDialog({ name, onClose, onDelete }: { name: string; onClose: () => void; onDelete: () => void }) {
  return (
    <Dialog title={`Delete ${name}?`} onClose={onClose}>
      <p className="muted" style={{ marginTop: 0 }}>
        Its schedule stops. You can undo this right after, and the file is kept in the scripts folder's trash for 30 days.
      </p>
      <div className="row wrap end dialog-actions">
        <button type="button" className="ghost" onClick={onClose} autoFocus>
          Cancel
        </button>
        <button type="button" className="danger" onClick={onDelete}>
          <Trash2 size={15} aria-hidden /> Delete
        </button>
      </div>
    </Dialog>
  );
}

/** "Version 0.1.0 · Check for updates", and a restart button when one is ready. */
function VersionRow() {
  const upd = useUpdateStatus();
  const [asked, setAsked] = useState(false);
  const [notes, setNotes] = useState(false);
  if (!upd) return null;
  const news = upd.whatsNew?.version === upd.version ? noteLines(upd.whatsNew.notes) : [];
  const note = upd.applying
    ? "Updating…"
    : upd.ready
      ? upd.waiting
        ? `Version ${upd.ready} installs once the work under way is done.`
        : `Version ${upd.ready} is ready.`
      : upd.checking
        ? "Checking…"
        : asked
          ? upd.checkError
            ? "Couldn't check. Are you online?"
            : "You have the latest version."
          : "Updates download by themselves.";
  return (
    <div className="field">
      <label>App</label>
      <div className="row wrap">
        <span>Version {upd.version}</span>
        {upd.ready && !upd.waiting && !upd.applying ? (
          <button type="button" className="primary small-btn" onClick={() => applyUpdate().catch(() => {})}>
            <RefreshCw size={14} aria-hidden /> Restart to update
          </button>
        ) : (
          <button
            type="button"
            className="small-btn"
            disabled={upd.checking || upd.applying}
            onClick={() => {
              setAsked(true);
              checkUpdates().catch(() => {});
            }}
          >
            <RefreshCw size={14} aria-hidden /> Check for updates
          </button>
        )}
      </div>
      <div className="hint" role="status">
        {note}
        {news.length > 0 && (
          <>
            {" "}
            <button type="button" className="link small" aria-expanded={notes} onClick={() => setNotes(!notes)}>
              What's new
            </button>
          </>
        )}
      </div>
      {notes && (
        <ul className="hint whats-new">
          {news.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function SettingsDialog({ api, state, onClose, onSaved }: { api: Api; state: State; onClose: () => void; onSaved: () => void }) {
  const [workspace, setWorkspace] = useState(state.workspace);
  const [err, setErr] = useState<string | null>(null);
  const [autostart, setAutostart] = useState<boolean | null>(null);

  const readAutostart = () => {
    if (!isTauri()) return;
    import("@tauri-apps/plugin-autostart").then((a) => a.isEnabled().then(setAutostart)).catch(() => {});
  };
  useEffect(readAutostart, []);

  if (isRemote()) {
    return (
      <Dialog title="Settings" onClose={onClose}>
        <div className="form">
          <p className="muted" style={{ margin: 0 }}>
            You're using Yenae Script on your computer from this device. Its settings are on the computer.
          </p>
          <div className="row wrap end dialog-actions">
            <button type="button" className="ghost" onClick={() => api.leave().then(() => location.reload()).catch((e) => setErr(e.message))}>
              Remove this device
            </button>
            <button type="button" className="primary" onClick={onClose}>
              <Check size={15} aria-hidden /> Done
            </button>
          </div>
          {err && (
            <div className="msg bad" role="alert">
              {err}
            </div>
          )}
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog title="Settings" onClose={onClose}>
      <div className="form">
        <div className="field">
          <label htmlFor="st-ws">Scripts folder</label>
          <PathField id="st-ws" kind="folder" title="Scripts folder" value={workspace} onChange={setWorkspace} describedBy="st-ws-hint" />
          <div className="hint" id="st-ws-hint">
            Where your scripts live. Each folder inside it is a group of scripts.
          </div>
        </div>

        {autostart !== null && (
          <label className="check">
            <input
              type="checkbox"
              checked={autostart}
              onChange={async (e) => {
                const a = await import("@tauri-apps/plugin-autostart");
                if (e.target.checked) await a.enable();
                else await a.disable();
                setAutostart(await a.isEnabled());
              }}
            />
            Open Yenae Script when you sign in, so scheduled scripts keep running
          </label>
        )}

        <VersionRow />

        <RemoteAccess api={api} onAutostart={readAutostart} />

        <AiConnect api={api} mcpUrl={state.mcpUrl} />

        {err && (
          <div className="msg bad" role="alert">
            {err}
          </div>
        )}
        <div className="row end dialog-actions">
          {workspace === state.workspace ? (
            // Nothing to save (autostart applies at once): one way out.
            <button type="button" className="primary" onClick={onClose}>
              <Check size={15} aria-hidden /> Done
            </button>
          ) : (
            <>
              <button type="button" className="ghost" onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="primary"
                onClick={async () => {
                  try {
                    await api.settings(workspace);
                    onSaved();
                    onClose();
                  } catch (e: any) {
                    setErr(e.message);
                  }
                }}
              >
                <Check size={15} aria-hidden /> Save
              </button>
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}
