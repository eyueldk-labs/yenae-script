/**
 * The gate for the person's other devices (see remote.ts): it serves the app's interface and
 * the part of the API that makes sense from elsewhere. Only the helper can talk to it, and
 * past the page itself only a device that was added here.
 */
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ServerWebSocket } from "bun";
import { NotFound, apiRequest, callApi } from "./api";
import type { Engine } from "./engine";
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
  "/api/run/say": "POST",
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
  const sockets = new Set<ServerWebSocket<{ device: string }>>();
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
    const file = resolve(dir, `.${path}`);
    if (!file.startsWith(resolve(dir) + sep) || !(await Bun.file(file).exists())) return new Response("Not found", { status: 404, headers: HEADERS });
    // Built files have their content's hash in their name; the icons and what makes it installable don't.
    const cache = path.startsWith("/assets/") ? "private, max-age=31536000, immutable" : "no-cache";
    return new Response(Bun.file(file), { headers: { ...HEADERS, "cache-control": cache } });
  }

  const gate: Gate = {
    port: 0,
    key: "",
    disconnect(device) {
      for (const ws of sockets) if (ws.data.device === device) ws.close(4401, "removed");
    },
    stop() {
      for (const off of offs) off();
      server.stop(true);
    },
  };

  const server = Bun.serve<{ device: string }>({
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
      if (!live && !path.startsWith("/api/") && !path.startsWith("/remote/")) return req.method === "GET" ? page(path) : new Response(null, { status: 405 });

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
      if (live) return server.upgrade(req, { data: { device: device.id } }) ? undefined : json({ error: "Upgrade failed" }, 400);
      if (path === "/remote/leave" && req.method === "POST") {
        remote.remove(device.id);
        return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; ${COOKIE_RULES}; Max-Age=0` });
      }
      if (!ALLOWED[url.pathname]?.split(" ").includes(req.method)) return json({ error: "That can only be done on the computer itself." }, 403);
      const renew: Record<string, string> = path === "/api/state" ? { "set-cookie": `${COOKIE}=${key}; ${COOKIE_RULES}; Max-Age=${YEAR}` } : {};
      try {
        const request = await apiRequest(req, url);
        // The body can take minutes to arrive, and the device may have been removed meanwhile.
        if (!remote.deviceOf(key)) return json({ error: "This device isn't added." }, 401);
        return json(await callApi(engine, request), 200, renew);
      } catch (e: any) {
        return json({ error: e?.message ?? String(e) }, e instanceof NotFound ? 404 : 400);
      }
    },
    websocket: {
      open: (ws) => void sockets.add(ws),
      close: (ws) => void sockets.delete(ws),
      message() {},
    },
  });
  gate.port = server.port!;
  return gate;
}
