import { useEffect, useState } from "react";
import { Pin, PinOff } from "lucide-react";
import { connect, isTauri, type Conn } from "./api";
import { store } from "./store";

/**
 * A script's page in its own window: a slim bar (title, pin on top) and the page itself,
 * served by the engine in a frame (it gets no access to the app).
 */
export function PageHost({ id }: { id: string }) {
  const q = new URLSearchParams(location.search);
  const title = q.get("title") || "Page";
  const [conn, setConn] = useState<Conn | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [pinned, setPinned] = useState(() => store.get<boolean>(`pin:${id}`, q.get("onTop") === "1"));

  useEffect(() => {
    document.title = title;
    connect()
      .then(setConn)
      .catch((e) => setErr(e?.message ?? String(e)));
  }, []);

  useEffect(() => {
    store.set(`pin:${id}`, pinned);
    if (!isTauri()) return;
    import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().setAlwaysOnTop(pinned)).catch(() => {});
  }, [pinned]);

  return (
    <div className="page-host">
      <div className="page-bar">
        <span className="grow page-title">{title}</span>
        <button className={`ib ${pinned ? "on" : ""}`} aria-pressed={pinned} title={pinned ? "Unpin (stop keeping on top)" : "Keep on top"} aria-label="Keep on top" onClick={() => setPinned(!pinned)}>
          {pinned ? <Pin size={15} /> : <PinOff size={15} />}
        </button>
      </div>
      {err ? (
        <p className="page-err">{err}</p>
      ) : conn ? (
        <iframe className="page-frame" title={title} src={`${conn.base}/page/${encodeURIComponent(id)}/?token=${encodeURIComponent(conn.token)}&script=${encodeURIComponent(id)}`} />
      ) : (
        <p className="page-err muted">Opening…</p>
      )}
    </div>
  );
}

/** Opens a script's page in its own window (in the browser preview: a new tab). */
export async function openPage(script: { id: string; name: string; page?: { title?: string; width?: number; height?: number; onTop?: boolean } }) {
  const p = script.page ?? {};
  const title = p.title || script.name;
  const onTop = store.get<boolean>(`pin:${script.id}`, !!p.onTop);
  const url = `index.html?page=${encodeURIComponent(script.id)}&title=${encodeURIComponent(title)}&onTop=${onTop ? 1 : 0}`;
  if (!isTauri()) {
    const token = new URLSearchParams(location.search).get("token") ?? "";
    window.open(`/${url.replace("index.html", "")}&token=${encodeURIComponent(token)}`, "_blank", `width=${p.width ?? 380},height=${(p.height ?? 480) + 32}`);
    return;
  }
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  // One window per script: opening it again brings it forward.
  const label = `page-${[...script.id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(36)}`;
  const existing = await WebviewWindow.getByLabel(label);
  if (existing) {
    await existing.show().catch(() => {});
    await existing.unminimize().catch(() => {});
    await existing.setFocus();
    return;
  }
  new WebviewWindow(label, { url, title, width: p.width ?? 380, height: (p.height ?? 480) + 32, alwaysOnTop: onTop, resizable: true, center: true });
}
