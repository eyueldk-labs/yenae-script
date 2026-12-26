/**
 * What a script's window gets from the app when it shows in a browser on another device:
 * `window.yenae`, the same as in the app's own windows (`bridge_js` in the shell's
 * script_ui.rs; keep the two alike). Here it talks to the launcher's page around it
 * (ScriptWindow.tsx), over a port of its own, which passes messages on to the engine.
 */
import type { WindowOpening } from "./ui";

function bridge(init: WindowOpening["init"], ticket: string) {
  const w = window as any;
  w.__YENAE_INIT__ = init;
  // The page can't keep anything in this browser (gate.ts), and would stop at the first try.
  for (const name of ["localStorage", "sessionStorage"]) {
    try {
      void w[name];
    } catch {
      const kept = new Map<string, string>();
      const storage = {
        getItem: (k: string) => kept.get(String(k)) ?? null,
        setItem: (k: string, v: string) => void kept.set(String(k), String(v)),
        removeItem: (k: string) => void kept.delete(String(k)),
        clear: () => kept.clear(),
        key: (i: number) => [...kept.keys()][i] ?? null,
        get length() {
          return kept.size;
        },
      };
      Object.defineProperty(w, name, { value: storage });
    }
  }
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const look = () => {
    document.documentElement.classList.toggle("dark", dark.matches);
    document.documentElement.classList.toggle("transparent", init.transparent);
  };
  look();
  dark.addEventListener("change", look);
  if (init.html && init.theme) document.write('<link rel="stylesheet" href="_theme.css">');

  const { port1: port, port2 } = new MessageChannel();
  parent.postMessage({ yenae: ticket }, location.origin, [port2]);
  const send = (msg: object) => port.postMessage(msg);
  const listeners = new Map<string, ((data: unknown) => void)[]>();
  const fire = (name: string, data: unknown) => {
    for (const f of listeners.get(name) ?? []) {
      try {
        f(data);
      } catch (e) {
        console.error(e);
      }
    }
  };
  const calls = new Map<number, { resolve(value: unknown): void; reject(e: Error): void }>();
  // Not from 1: answers to the page's earlier self can still come after a reload.
  let next = Date.now();
  w.yenae = {
    state: init.state,
    api: new Proxy(
      {},
      {
        get: (_, name) =>
          typeof name !== "string" || name === "then" || name === "toJSON"
            ? undefined
            : (data: unknown) =>
                new Promise((resolve, reject) => {
                  const id = next++;
                  calls.set(id, { resolve, reject });
                  send({ kind: "call", id, name, data: data ?? null });
                }),
      },
    ),
    on(name: string, fn: (data: unknown) => void) {
      listeners.set(name, [...(listeners.get(name) ?? []), fn]);
      return () => listeners.set(name, (listeners.get(name) ?? []).filter((f) => f !== fn));
    },
    emit: (name: string, data: unknown) => send({ kind: "emit", name, data: data ?? null }),
    window: { close: () => send({ kind: "close" }), minimize: () => send({ kind: "minimize" }), startDrag() {} },
  };
  port.onmessage = ({ data: m }) => {
    if (m.kind === "state") fire("state", (w.yenae.state = m.state));
    else if (m.kind === "emit") fire(m.name, m.data);
    else if (m.kind === "reply") {
      const c = calls.get(m.call);
      calls.delete(m.call);
      if (m.error != null) c?.reject(new Error(m.error));
      else c?.resolve(m.value);
    } else if (m.kind === "lost") {
      for (const c of calls.values()) c.reject(new Error("The connection to your computer was interrupted."));
      calls.clear();
    }
  };
  send({ kind: "hello" });
}

/** A window's page with the bridge in it, before anything of its own runs. */
export function withBridge(html: string, init: WindowOpening["init"], ticket: string) {
  // A state can hold "</script>".
  const args = [init, ticket].map((a) => JSON.stringify(a).replaceAll("<", "\\u003c")).join(", ");
  // Straight after the doctype: the browser puts it in the head, whether or not the page spells one out.
  const [doctype] = /^\s*(?:<!--[\s\S]*?-->\s*)*(<!doctype[^>]*>)?/i.exec(html)!;
  return `${doctype}<script>(${bridge})(${args});</script>${html.slice(doctype.length)}`;
}
