import type { ServerWebSocket } from "bun";
import type { Engine } from "./engine";
import { handleMcp } from "./mcp";
import { NotFound, apiRequest, callApi } from "./api";

/** Origins allowed to call the API from a browser: the Tauri webview and the Vite dev server. */
const ALLOWED_ORIGINS = new Set([
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "http://localhost:1420",
  "http://127.0.0.1:1420",
]);

export function serve(engine: Engine) {
  const sockets = new Set<ServerWebSocket<unknown>>();
  const broadcast = (msg: unknown) => {
    const s = JSON.stringify(msg);
    for (const ws of sockets) ws.send(s);
  };
  engine.runs.on((m) => broadcast(m));
  engine.onChange(() => broadcast({ type: "state" }));

  const authed = (req: Request, url: URL) => {
    const h = req.headers.get("authorization");
    const token = h?.startsWith("Bearer ") ? h.slice(7) : url.searchParams.get("token");
    return token === engine.settings.token;
  };

  const cors = (req: Request): Record<string, string> => {
    const origin = req.headers.get("origin");
    if (!origin || !ALLOWED_ORIGINS.has(origin)) return {};
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      vary: "origin",
    };
  };

  const json = (req: Request, data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...cors(req) } });

  return Bun.serve({
    hostname: "127.0.0.1",
    port: engine.settings.port,
    idleTimeout: 255, // MCP run_script can wait a while
    development: false,
    async fetch(req, server) {
      const url = new URL(req.url);
      const origin = req.headers.get("origin");
      // A web page in a browser must never drive the engine (DNS rebinding, CSRF).
      if (origin && !ALLOWED_ORIGINS.has(origin)) return new Response("Forbidden origin", { status: 403 });
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
      if (url.pathname === "/health") return json(req, { ok: true });
      if (!authed(req, url)) return json(req, { error: "Unauthorized" }, 401);

      if (url.pathname === "/ws") {
        return server.upgrade(req) ? undefined : new Response("Upgrade failed", { status: 400 });
      }

      if (url.pathname === "/mcp") {
        // An agent's question to the person can wait for a long time.
        server.timeout(req, 0);
        if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
        const body = await req.json().catch(() => null);
        engine.aiRequests++;
        const out = await handleMcp(engine, body).finally(() => engine.aiRequests--);
        if (out === null) return new Response(null, { status: 202 });
        return json(req, out);
      }

      try {
        return json(req, await callApi(engine, await apiRequest(req, url)));
      } catch (e: any) {
        return json(req, { error: e?.message ?? String(e) }, e instanceof NotFound ? 404 : 400);
      }
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
      },
      close(ws) {
        sockets.delete(ws);
      },
      message() {},
    },
  });
}
