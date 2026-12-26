import { useEffect, useRef } from "react";
import { AppWindow, ArrowDownToLine, Ellipsis, LayoutGrid, Maximize2, Minimize2, PanelBottom, Pin, PinOff } from "lucide-react";
import { ScriptIcon } from "./icons";
import { closePanel, drawIcon, openLauncher, pickWidget, putWidget, setWidgetIcon, setWidgetSmall, showWidget, useWidgets, widgetMenu, type Widget } from "./widgetState";

/** The panel by the clock: a tab for each window scripts have open, and the picked one beside them. Its window lies over `.wp-room`. */
export function WidgetsPanel() {
  const { widgets, picked, ready } = useWidgets();
  const now = widgets.find((w) => w.label === picked);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closePanel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="wp">
      <nav className="wp-tabs" aria-label="Windows">
        {widgets.map((w) => (
          <button key={w.label} className="wp-tab" aria-current={w === now || undefined} title={w.name} onClick={() => pickWidget(w.label)}>
            <span className="wp-tab-icon">
              <ScriptIcon script={w.script} size={32} />
              {w.spot === "top" && <Pin size={11} className="wp-badge" aria-label="On top" />}
            </span>
            <span className="wp-tab-name">{w.name}</span>
          </button>
        ))}
      </nav>
      <header className="wp-head">
        <b className="grow wp-name">{now?.name ?? "Windows"}</b>
        {now?.spot === "panel" && (
          <>
            <button className="act open" onClick={() => putWidget(now.label, "top")}>
              <Pin size={14} aria-hidden /> Keep on top
            </button>
            <More widget={now} />
          </>
        )}
      </header>
      <main className="wp-room">
        {ready && !now && <Note text="No windows open. Run a script that has one, and it shows up here." />}
        {now && now.spot !== "panel" && <Elsewhere widget={now} />}
      </main>
      <footer className="wp-foot">
        <button className="wp-launch" onClick={openLauncher}>
          <LayoutGrid size={15} aria-hidden /> Open launcher
        </button>
        <span className="muted small">Ctrl+Shift+Space</span>
      </footer>
    </div>
  );
}

const WHERE = {
  own: "is open in its own window.",
  top: "stays on top of your other windows.",
  taskbar: "has its own button on the taskbar.",
};

/** The picked widget shows somewhere else: say where, and offer to go there or bring it here. */
function Elsewhere({ widget: w }: { widget: Widget }) {
  if (w.spot === "panel") return null;
  return (
    <Note text={`${w.name} ${WHERE[w.spot]}`}>
      <button className="tint" onClick={() => putWidget(w.label, "panel")}>
        <ArrowDownToLine size={15} aria-hidden /> Bring it here
      </button>
      <button onClick={() => showWidget(w.label)}>
        <AppWindow size={15} aria-hidden /> Show it
      </button>
    </Note>
  );
}

function Note({ text, children }: { text: string; children?: React.ReactNode }) {
  return (
    <div className="center">
      <p>{text}</p>
      {children && <div className="row wrap wp-choices">{children}</div>}
    </div>
  );
}

function More({ widget }: { widget: Widget }) {
  return (
    <button className="ib" aria-label="More places for it" title="More places for it" aria-haspopup="menu" onClick={() => widgetMenu(widget.label)}>
      <Ellipsis size={17} aria-hidden />
    </button>
  );
}

/** The frame of a widget outside the panel: a bar to drag it by, over the widget's own window. Small, it is only the bar. */
export function WidgetHolder({ label }: { label: string }) {
  const { widgets } = useWidgets();
  const w = widgets.find((x) => x.label === label);
  const tile = useRef<HTMLSpanElement>(null);
  const id = w && `${w.script.id} ${w.script.icon}`;
  useEffect(() => {
    const el = tile.current?.querySelector<HTMLElement>(".glyph");
    if (el) drawIcon(el).then((png) => png && setWidgetIcon(png), console.error);
  }, [id]);
  if (!w) return <div className="wh" />;
  const small = w.small;
  return (
    <div className="wh">
      <header className="wh-bar" data-tauri-drag-region>
        <span ref={tile} className="wh-tile">
          <ScriptIcon script={w.script} size={24} />
        </span>
        <b className="grow wp-name" title={w.name}>
          {small ? w.title : w.name}
        </b>
        {w.spot === "top" && (
          <button className="ib" aria-label={small ? "Make it big" : "Make it small"} title={small ? "Make it big" : "Make it small"} onClick={() => setWidgetSmall(label, !small)}>
            {small ? <Maximize2 size={15} aria-hidden /> : <Minimize2 size={15} aria-hidden />}
          </button>
        )}
        {!small && w.spot === "top" && (
          <button className="ib on" aria-label="Back to the panel" title="Back to the panel" onClick={() => putWidget(label, "panel")}>
            <PinOff size={15} aria-hidden />
          </button>
        )}
        {!small && w.spot === "taskbar" && (
          <button className="ib" aria-label="Back to the panel" title="Back to the panel" onClick={() => putWidget(label, "panel")}>
            <PanelBottom size={15} aria-hidden />
          </button>
        )}
        {!small && <More widget={w} />}
      </header>
    </div>
  );
}
