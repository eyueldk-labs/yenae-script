import { useCallback, useEffect, useRef, useState } from "react";
import { Api, connect, isTauri, type RunSummary, type Script, type State } from "./api";
import { isLive } from "./fmt";
import { setHueIds } from "./icons";

/** Where a script's window lives on the computer; see src-tauri/src/widgets.rs, which calls such a window a widget. */
export type Spot = "own" | "panel" | "top" | "taskbar";
type Shell = { picked: string | null; items: Record<string, { spot: Spot; small: boolean; order: number }> };

export interface Widget {
  label: string;
  script: Pick<Script, "id" | "name" | "icon">;
  /** The script's name, or the window's title when the script has several. */
  name: string;
  /** What the window calls itself now: a timer can put its time there. */
  title: string;
  spot: Spot;
  small: boolean;
}

/** Which of the app's frames this page is in: "panel", "w-<window>", or null for the main window. */
export function frameLabel(): string | null {
  const label = isTauri() ? ((window as any).__TAURI_INTERNALS__.metadata?.currentWindow?.label as string | undefined) : undefined;
  return label && label !== "main" ? label : null;
}

const invoke = async (cmd: string, args?: Record<string, unknown>) => (await import("@tauri-apps/api/core")).invoke<any>(cmd, args).catch((e) => console.error(cmd, e));

export const pickWidget = (label: string) => invoke("widget_pick", { label });
export const putWidget = (label: string, to: Spot) => invoke("widget_put", { label, to });
export const showWidget = (label: string) => invoke("widget_show", { label });
export const setWidgetSmall = (label: string, small: boolean) => invoke("widget_small", { label, small });
export const widgetMenu = (label: string) => invoke("widget_menu", { label });
export const setWidgetIcon = (icon: string) => invoke("widget_icon", { icon });
export const closePanel = () => invoke("widgets_close");
export const openLauncher = () => invoke("show_window");

/** The running scripts' windows in the order they opened, with where each lives. */
export function listWidgets(state: Pick<State, "scripts"> | null, runs: Iterable<RunSummary>, shell: Shell | null): Widget[] {
  if (!state || !shell) return [];
  const out: (Widget & { order: number })[] = [];
  for (const r of runs) {
    if (!isLive(r)) continue;
    const script = state.scripts.find((s) => s.id === r.script) ?? { id: r.script, name: r.script };
    for (const w of r.windows ?? []) {
      const at = shell.items[w.label];
      if (at) out.push({ label: w.label, script, name: r.windows!.length > 1 ? w.title : script.name, title: w.title, ...at });
    }
  }
  return out.sort((a, b) => a.order - b.order);
}

/** The widgets, kept current from the engine (scripts and their windows) and the shell (where they are). */
export function useWidgets() {
  const [api, setApi] = useState<Api | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [runs, setRuns] = useState<Record<string, RunSummary>>({});
  const [shell, setShell] = useState<Shell | null>(null);

  useEffect(() => {
    connect().then((c) => setApi(new Api(c)), () => {});
    invoke("widgets").then((s) => s && setShell(s));
    let off: (() => void) | undefined;
    let stopped = false;
    import("@tauri-apps/api/event").then(({ listen }) => listen<Shell>("widgets", (e) => setShell(e.payload)).then((f) => (stopped ? f() : (off = f))));
    return () => {
      stopped = true;
      off?.();
    };
  }, []);

  const asked = useRef(0);
  const refresh = useCallback(async () => {
    if (!api) return;
    const turn = ++asked.current;
    const s = await api.state().catch(() => null);
    if (!s || turn !== asked.current) return;
    setHueIds(s.scripts.map((x) => x.id));
    setState(s);
    setRuns(Object.fromEntries(s.live.map((r) => [r.id, r])));
  }, [api]);

  useEffect(() => {
    if (!api) return;
    refresh();
    return api.listen(
      (m) => {
        if (m.type === "state") refresh();
        else if (m.type === "run") setRuns((p) => ({ ...p, [m.run.id]: m.run }));
      },
      (up) => up && refresh(),
    );
  }, [api, refresh]);

  return { widgets: listWidgets(state, Object.values(runs), shell), picked: shell?.picked ?? null, ready: !!state && !!shell };
}

/** An element's SVG icon on a tile of its colour, as a base64 PNG for the taskbar. */
export async function drawIcon(tile: HTMLElement, size = 256): Promise<string | null> {
  const svg = tile.querySelector("svg")?.cloneNode(true) as SVGElement | undefined;
  if (!svg) return null;
  svg.setAttribute("stroke", "#fff");
  svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const inner = Math.round(size * 0.6);
  svg.setAttribute("width", String(inner));
  svg.setAttribute("height", String(inner));
  const img = new Image();
  img.src = `data:image/svg+xml,${encodeURIComponent(svg.outerHTML)}`;
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const g = canvas.getContext("2d")!;
  g.fillStyle = getComputedStyle(tile).backgroundColor;
  g.beginPath();
  g.roundRect(0, 0, size, size, size / 4.5);
  g.fill();
  g.drawImage(img, (size - inner) / 2, (size - inner) / 2);
  return canvas.toDataURL("image/png").split(",")[1]!;
}
