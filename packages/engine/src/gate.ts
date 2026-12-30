/**
 * The gate for the person's other devices (see remote.ts): it serves the app's interface and
 * the part of the API that makes sense from elsewhere. Only the helper can talk to it, and
 * past the page itself only a device that was added here.
 *
 * It also shows scripts' windows. What a window shows is a script's own page, so it never gets
 * to act as the app's: it is sandboxed (an origin of its own, without the device's key), its
 * files are served under a ticket only that device gets, and it reaches nothing but its script,
 * through the launcher's page around it (bridge.ts, ScriptWindow.tsx).
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ServerWebSocket } from "bun";
import { NotFound, apiRequest, callApi } from "./api";
import { withBridge } from "./bridge";
import type { Engine } from "./engine";
import type { FromViewer } from "./ui";
import { RUNTIME_URL } from "./views";
import type { Remote } from "./remote";

/**
 * What another device may call, and how. Not here: this computer's settings, AI apps' keys,
 * updates, remote access itself, and what opens something on this computer's screen.
 */
const ALLOWED: Record<string, "GET" | "POST" | "GET POST"> = {
  "/api/state": "GET",
  "/api/rescan": "POST",
  "/api/run": "POST",
  "/api/runs": "GET",
  "/api/run/get": "GET",
  "/api/run/stop": "POST",
  "/api/run/restart": "POST",
  "/api/run/say": "POST",
  "/api/run/continue": "POST",
  "/api/run/answer": "POST",
  "/api/chat": "GET POST",
  "/api/agent-models": "GET",
  "/api/update-scripts": "POST",
  "/api/presets": "POST",
  "/api/startup": "POST",
  "/api/always-on": "POST",
  "/api/schedule": "POST",
  "/api/script": "POST",
  "/api/script/files": "GET",
  "/api/script/file": "GET POST",
  "/api/script/rename": "POST",
  "/api/package/rename": "POST",
  "/api/script/delete": "POST",
  "/api/script/restore": "POST",
  "/api/edit-with": "POST",
};

const COOKIE = "__Host-yenae";
const COOKIE_RULES = "Path=/; Secure; HttpOnly; SameSite=Strict";
/** An invite's code with room to spare: anyone in the network may send one, so nothing bigger is read. */
const MAX_ADD = 1000;
const MAX_BODY = 20 * 1024 * 1024;
/** The longest browsers keep a cookie; it is renewed at every visit. */
const YEAR = 400 * 86_400;

const HEADERS = {
  "content-security-policy":
    "default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

/** For a script's window: whatever it could load in the app's own windows, but in a sandbox. */
const VIEW_HEADERS = {
  "content-security-policy": "sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  // The sandbox counts as another site, also for its own files.
  "access-control-allow-origin": "*",
};
const VIEW_PATH = "/window/";

interface Socket {
  device: string;
  /** The scripts' windows this browser shows. */
  views: Map<string, ReturnType<Engine["ui"]["watch"]>>;
}

export interface Gate {
  port: number;
  /** What the helper sends along, so nothing else on this computer gets answers here. */
  key: string;
  /** Closes a removed device's connections. */
  disconnect(device: string): void;
  stop(): void;
}

/** The interface's files: in a small update, in the installed app, or built in development. */
function uiDir() {
  const dirs = [join(import.meta.dir, "..", "ui"), join(import.meta.dir, "ui"), join(import.meta.dir, "../../../apps/desktop/dist")];
  return dirs.find((d) => existsSync(join(d, "index.html")));
}

/** A file in `dir`, or null when there's none there. */
async function fileIn(dir: string, path: string) {
  const file = resolve(dir, `./${path}`);
  return file.startsWith(resolve(dir) + sep) && (await Bun.file(file).exists()) ? file : null;
}

/** "iPhone, Safari", from what the browser says about itself. */
export function deviceName(agent: string) {
  const os = /iPhone/.test(agent) ? "iPhone" : /iPad/.test(agent) ? "iPad" : /Android/.test(agent) ? "Android" : /Windows/.test(agent) ? "Windows" : /Mac OS X/.test(agent) ? "Mac" : /CrOS/.test(agent) ? "Chromebook" : /Linux/.test(agent) ? "Linux" : "Device";
  const browser = /Edg/.test(agent) ? "Edge" : /Firefox|FxiOS/.test(agent) ? "Firefox" : /Chrome|CriOS/.test(agent) ? "Chrome" : /Safari/.test(agent) ? "Safari" : "";
  return browser ? `${os}, ${browser}` : os;
}

/** The address's path as text, or null if it isn't one (`%ff`, a zero byte). */
function decodedPath(url: URL) {
  try {
    const path = decodeURIComponent(url.pathname);
    return path.includes("\0") ? null : path;
  } catch {
    return null;
  }
}

export function serveGate(engine: Engine, remote: Remote): Gate {
  const sockets = new Set<ServerWebSocket<Socket>>();
  const broadcast = (msg: unknown) => {
    const s = JSON.stringify(msg);
    for (const ws of sockets) ws.send(s);
  };
  const offs = [engine.runs.on(broadcast), engine.onChange(() => broadcast({ type: "state" }))];

  const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(data, { status, headers: { ...HEADERS, ...headers } });

  async function page(path: string) {
    const dir = uiDir();
    if (!dir) return new Response("The interface isn't built.", { status: 404, headers: HEADERS });
    if (path === "/") {
      const html = (await Bun.file(join(dir, "index.html")).text()).replace("<head>", '<head><meta name="yenae-remote" content="1" />');
      return new Response(html, { headers: { ...HEADERS, "content-type": "text/html; charset=utf-8" } });
    }
    const file = await fileIn(dir, path);
    if (!file) return new Response("Not found", { status: 404, headers: HEADERS });
    // Built files have their content's hash in their name; the icons and what makes it installable don't.
    const cache = path.startsWith("/assets/") ? "private, max-age=31536000, immutable" : "no-cache";
    return new Response(Bun.file(file), { headers: { ...HEADERS, "cache-control": cache } });
  }

  /** Which device may load which window's files. */
  const tickets = new Map<string, { device: string; label: string }>();

  /** How a device shows a window: its page's address, or the web address it shows. */
  function openWindow(device: string, label: string) {
    for (const [ticket, t] of tickets) if (!engine.ui.opened(t.label)) tickets.delete(ticket);
    const w = engine.ui.opened(label);
    if (!w) return null;
    const { title, size } = w.options;
    if (w.url) return { title, size, url: w.url };
    let ticket = [...tickets].find(([, t]) => t.device === device && t.label === label)?.[0];
    if (!ticket) tickets.set((ticket = randomBytes(24).toString("base64url")), { device, label });
    return { title, size, ticket, src: `${VIEW_PATH}${ticket}/${encodeURIComponent(w.entry!)}` };
  }

  async function view(path: string) {
    const none = () => new Response("Not found", { status: 404, headers: VIEW_HEADERS });
    const [ticket = "", ...rest] = path.slice(VIEW_PATH.length).split("/");
    const name = rest.join("/");
    const label = tickets.get(ticket)?.label;
    const w = label && engine.ui.opened(label);
    if (!w || !w.dir) return none();
    const file = w.files && Object.hasOwn(w.files, name) ? w.files[name]! : await fileIn(w.dir, name);
    if (!file) return none();
    if (!/\.html?$/i.test(name)) return new Response(Bun.file(file), { headers: VIEW_HEADERS });
    const html = await Bun.file(file).text();
    return new Response(withBridge(html, w.init, ticket), { headers: { ...VIEW_HEADERS, "content-type": "text/html; charset=utf-8" } });
  }

  /** What every script's window shares: the app's own React and components, so anyone may have them. */
  async function runtime(req: Request, path: string) {
    const dir = await engine.ui.runtime();
    const file = await fileIn(dir, path.slice(RUNTIME_URL.length));
    if (!file) return new Response("Not found", { status: 404, headers: VIEW_HEADERS });
    const headers = { ...VIEW_HEADERS, "cache-control": "no-cache", etag: `"${(await Bun.file(join(dir, "version.txt")).text()).trim()}"` };
    if (req.headers.get("if-none-match") === headers.etag) return new Response(null, { status: 304, headers });
    return new Response(Bun.file(file), { headers });
  }

  /** A browser says something for a window it shows. */
  function fromViewer(ws: ServerWebSocket<Socket>, raw: string | Buffer) {
    if (!sockets.has(ws)) return;
    let said: { label?: unknown; msg?: FromViewer | { kind: "bye" } };
    try {
      said = JSON.parse(String(raw));
    } catch {
      return;
    }
    const { label, msg } = said ?? {};
    if (typeof label !== "string" || !msg) return;
    const { views } = ws.data;
    if (msg.kind === "bye") {
      views.get(label)?.stop();
      views.delete(label);
      return;
    }
    if (msg.kind === "hello" && !views.has(label)) views.set(label, engine.ui.watch(label, (m) => ws.send(JSON.stringify({ type: "window", label, msg: m }))));
    views.get(label)?.say(msg);
  }

  function gone(ws: ServerWebSocket<Socket>) {
    sockets.delete(ws);
    for (const v of ws.data.views.values()) v.stop();
    ws.data.views.clear();
  }

  const gate: Gate = {
    port: 0,
    key: "",
    disconnect(device) {
      for (const [ticket, t] of tickets) if (t.device === device) tickets.delete(ticket);
      for (const ws of sockets) {
        if (ws.data.device !== device) continue;
        gone(ws);
        ws.close(4401, "removed");
      }
    },
    stop() {
      for (const off of offs) off();
      for (const ws of sockets) gone(ws);
      server.stop(true);
    },
  };

  const server = Bun.serve<Socket>({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 255,
    maxRequestBodySize: MAX_BODY,
    // Bun's own error page shows code and folder names.
    development: false,
    error: () => json({ error: "Something went wrong." }, 500),
    async fetch(req, server) {
      const address = remote.address;
      if (!gate.key || req.headers.get("x-yenae-key") !== gate.key) return new Response("Forbidden", { status: 403 });
      if (!address || `https://${req.headers.get("host")}` !== address) return new Response("Forbidden", { status: 403 });
      const url = new URL(req.url);
      const path = decodedPath(url);
      if (path === null) return json({ error: "Bad address" }, 400);
      const live = path === "/ws";
      if (!live && !path.startsWith("/api/") && !path.startsWith("/remote/")) {
        if (req.method !== "GET") return new Response(null, { status: 405 });
        return path.startsWith(VIEW_PATH) ? view(path) : path.startsWith(RUNTIME_URL) ? runtime(req, path) : page(path);
      }

      // Only our own page may change anything or listen in, never another site in the same browser.
      if ((live || req.method !== "GET") && req.headers.get("origin") !== address) return json({ error: "Forbidden" }, 403);

      if (path === "/remote/add" && req.method === "POST") {
        if (!(Number(req.headers.get("content-length") ?? Infinity) <= MAX_ADD)) return json({ error: "That isn't a code." }, 413);
        const { code } = (await req.json().catch(() => ({}))) as { code?: unknown };
        const added = remote.accept(String(code ?? ""), deviceName(req.headers.get("user-agent") ?? ""));
        if (!added) return json({ error: "This code has been used or has run out. Make a new one on your computer." }, 403);
        return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=${added.key}; ${COOKIE_RULES}; Max-Age=${YEAR}` });
      }

      const key = new Bun.CookieMap(req.headers.get("cookie") ?? "").get(COOKIE);
      const device = key ? remote.deviceOf(key) : null;
      if (!key || !device) return json({ error: "This device isn't added." }, 401);
      if (live) return server.upgrade(req, { data: { device: device.id, views: new Map() } }) ? undefined : json({ error: "Upgrade failed" }, 400);
      if (path === "/remote/leave" && req.method === "POST") {
        remote.remove(device.id);
        return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; ${COOKIE_RULES}; Max-Age=0` });
      }
      if (path === "/remote/window" && req.method === "GET") {
        const w = openWindow(device.id, url.searchParams.get("label") ?? "");
        return w ? json(w) : json({ error: "This window is closed." }, 404);
      }
      if (!ALLOWED[url.pathname]?.split(" ").includes(req.method)) return json({ error: "That can only be done on the computer itself." }, 403);
      const renew: Record<string, string> = path === "/api/state" ? { "set-cookie": `${COOKIE}=${key}; ${COOKIE_RULES}; Max-Age=${YEAR}` } : {};
      try {
        const request = await apiRequest(req, url);
        // The body can take minutes to arrive, and the device may have been removed meanwhile.
        if (!remote.deviceOf(key)) return json({ error: "This device isn't added." }, 401);
        return json(await callApi(engine, { ...request, away: true }), 200, renew);
      } catch (e: any) {
        return json({ error: e?.message ?? String(e) }, e instanceof NotFound ? 404 : 400);
      }
    },
    websocket: {
      open: (ws) => void sockets.add(ws),
      close: gone,
      message: fromViewer,
      maxPayloadLength: MAX_BODY,
    },
  });
  gate.port = server.port!;
  return gate;
}
