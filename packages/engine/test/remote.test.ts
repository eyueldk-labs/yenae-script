import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine";
import { deviceName } from "../src/gate";
import { serve } from "../src/server";
import { writePackage } from "../src/workspace";

const ADDRESS = "https://yenae-pc.example.ts.net";
let dir: string;
let network: string;
let engine: Engine;
let local: ReturnType<typeof serve>;
let given: { to: string; key: string };

const until = async (what: () => unknown) => {
  for (const end = Date.now() + 10_000; !what(); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`Never happened: ${what}`);
};
const say = (status: object) => writeFileSync(join(network, "say"), JSON.stringify(status));
const step = () => engine.remote.info().status.step;

/** A request as the helper passes it on. */
const ask = (path: string, { cookie, body, origin = ADDRESS, headers }: { cookie?: string; body?: unknown; origin?: string; headers?: Record<string, string> } = {}) =>
  fetch(`http://${given.to}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { host: new URL(ADDRESS).host, "x-yenae-key": given.key, origin, ...(cookie && { cookie }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
/** The app's window on this computer. */
const own = async (path: string, body?: unknown): Promise<any> => {
  const res = await fetch(`http://127.0.0.1:${local.port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${engine.settings.token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json();
};
const addDevice = async () => {
  const { url } = await own("/api/remote/invite", {});
  const res = await ask("/remote/add", { body: { code: url.split("#add=")[1] } });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
};

async function turnOn() {
  rmSync(network, { recursive: true, force: true });
  await own("/api/remote", { on: true });
  await until(() => existsSync(join(network, "given.json")));
  await Bun.sleep(50);
  given = JSON.parse(readFileSync(join(network, "given.json"), "utf8"));
  say({ state: "on", address: ADDRESS });
  await until(() => step() === "on");
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "yenae-remote-"));
  network = join(dir, "data", "remote", "network");
  process.env.YENAE_REMOTE_HELPER = JSON.stringify([process.execPath, join(import.meta.dir, "fake-helper.ts")]);
  engine = new Engine(join(dir, "data"), { workspace: join(dir, "ws"), port: 0 }, { examples: false });
  engine.start();
  local = serve(engine);
  writePackage(join(dir, "ws"), "p", [{ exportAs: "default", file: "hi.ts", body: `import { defineScript } from "@yenae/script";\nexport default defineScript({ name: "Hi", run() { console.log("hi there"); } });` }]);
  await engine.rescan();
  await turnOn();
}, 60_000);

afterAll(async () => {
  delete process.env.YENAE_REMOTE_HELPER;
  engine.stop();
  local.stop(true);
  await Bun.sleep(200);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {}
});

test("it is off until switched on", () => {
  const fresh = mkdtempSync(join(tmpdir(), "yenae-off-"));
  const other = new Engine(join(fresh, "data"), { workspace: join(fresh, "ws"), port: 0 }, { examples: false });
  other.remote.start();
  expect(other.remote.info()).toEqual({ on: false, status: { step: "off" }, devices: [] });
  expect(() => other.remote.invite()).toThrow("isn't on");
});

test("only the helper reaches the gate, and only for this computer's address", async () => {
  expect((await ask("/", { headers: { "x-yenae-key": "guess" } })).status).toBe(403);
  expect((await ask("/", { headers: { host: "evil.example" } })).status).toBe(403);
});

test("a device that wasn't added gets nothing but the page", async () => {
  for (const path of ["/api/state", "/api/remote", "/ws"]) expect((await ask(path)).status).toBe(401);
  expect((await ask("/api/run", { body: { script: "p" } })).status).toBe(401);
  // The key of the app's own window is no way in either.
  expect((await ask(`/api/state?token=${engine.settings.token}`, { headers: { authorization: `Bearer ${engine.settings.token}` } })).status).toBe(401);
  expect((await ask("/remote/add", { body: { code: "guess" } })).status).toBe(403);
});

test("an invite adds one device, once, which can then run scripts and follow them", async () => {
  const { url } = await own("/api/remote/invite", {});
  expect(url).toStartWith(`${ADDRESS}/#add=`);
  const code = url.split("#add=")[1];
  const res = await ask("/remote/add", { body: { code }, headers: { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) Version/26.1 Mobile Safari/604.1" } });
  const set = res.headers.get("set-cookie")!;
  for (const rule of ["Secure", "HttpOnly", "SameSite=Strict"]) expect(set).toContain(rule);
  expect((await ask("/remote/add", { body: { code } })).status).toBe(403);
  expect((await own("/api/remote")).devices.map((d: any) => d.name)).toContain("iPhone, Safari");

  const cookie = set.split(";")[0]!;
  const state: any = await (await ask("/api/state", { cookie })).json();
  expect(state.scripts.map((s: any) => s.id)).toEqual(["p"]);
  expect(JSON.stringify(state)).not.toContain(engine.settings.token);

  const heard: any[] = [];
  const ws = new WebSocket(`ws://${given.to}/ws`, { headers: { host: new URL(ADDRESS).host, "x-yenae-key": given.key, origin: ADDRESS, cookie } } as any);
  ws.onmessage = (e) => heard.push(JSON.parse(String(e.data)));
  await until(() => ws.readyState === WebSocket.OPEN);
  const { id }: any = await (await ask("/api/run", { cookie, body: { script: "p" } })).json();
  await until(() => heard.some((m) => m.type === "run" && m.run.id === id && m.run.status === "ok"));

  // Removed: its connection closes and its key is no good.
  let closed = false;
  ws.onclose = () => (closed = true);
  const { devices } = await own("/api/remote");
  await own("/api/remote/remove", { device: devices.at(-1).id });
  await until(() => closed);
  expect((await ask("/api/state", { cookie })).status).toBe(401);
});

test("another device can't touch this computer's own settings", async () => {
  const cookie = await addDevice();
  for (const path of ["/api/remote", "/api/remote/invite", "/api/remote/cancel-invite", "/api/remote/sign-out", "/api/settings", "/api/ai/connect", "/api/handover", "/api/open", "/api/window/show", "/api/nonsense"])
    expect([path, (await ask(path, { cookie, body: {} })).status]).toEqual([path, 403]);
  for (const path of ["/api/ai", "/api/remote", "/api/script/delete", "/api/run"]) expect([path, (await ask(path, { cookie })).status]).toEqual([path, 403]);
});

test("removing a device also stops what it had begun to send, and the open invite", async () => {
  const cookie = await addDevice();
  const { url } = await own("/api/remote/invite", {});
  const before = engine.store.listRuns("p", 50).length;
  const body = JSON.stringify({ script: "p" });
  const [host, port] = given.to.split(":");
  const socket = connect(Number(port), host!);
  let answer = "";
  socket.on("data", (d) => (answer += d));
  const head = ["POST /api/run HTTP/1.1", `Host: ${new URL(ADDRESS).host}`, `X-Yenae-Key: ${given.key}`, `Origin: ${ADDRESS}`, `Cookie: ${cookie}`, `Content-Length: ${body.length}`, "", ""];
  socket.write(head.join("\r\n") + body.slice(0, 5));
  await Bun.sleep(200);
  await own("/api/remote/remove", { device: (await own("/api/remote")).devices.at(-1).id });
  socket.write(body.slice(5));
  await until(() => answer);
  socket.destroy();
  expect(answer).toStartWith("HTTP/1.1 401");
  expect(engine.store.listRuns("p", 50).length).toBe(before);
  expect((await ask("/remote/add", { body: { code: url.split("#add=")[1] } })).status).toBe(403);
});

test("a cancelled invite adds nothing", async () => {
  const { url } = await own("/api/remote/invite", {});
  await own("/api/remote/cancel-invite", {});
  expect((await ask("/remote/add", { body: { code: url.split("#add=")[1] } })).status).toBe(403);
});

test("a device that wasn't added can't make the gate show its code or read much", async () => {
  for (const path of ["/%ff", "/x%00"]) {
    const res = await ask(path);
    expect([path, res.status, await res.text()]).toEqual([path, 400, '{"error":"Bad address"}']);
  }
  expect((await ask("/remote/add", { body: { code: "x".repeat(2000) } })).status).toBe(413);
});

test("another site in the same browser can't act as the device", async () => {
  const cookie = await addDevice();
  expect((await ask("/api/run", { cookie, body: { script: "p" }, origin: "https://evil.example" })).status).toBe(403);
  expect((await ask("/ws", { cookie, origin: "https://evil.example" })).status).toBe(403);
});

test("a device can take itself off", async () => {
  const cookie = await addDevice();
  expect((await ask("/remote/leave", { cookie, body: {} })).status).toBe(200);
  expect((await ask("/api/state", { cookie })).status).toBe(401);
});

test("switched off, nothing answers; on again, added devices still work; signing out forgets them", async () => {
  const cookie = await addDevice();
  await own("/api/remote", { on: false });
  expect(step()).toBe("off");
  await expect(ask("/")).rejects.toThrow();
  await turnOn();
  expect((await ask("/api/state", { cookie })).status).toBe(200);
  await own("/api/remote/sign-out", {});
  expect(engine.remote.info()).toEqual({ on: false, status: { step: "off" }, devices: [] });
  expect(existsSync(network)).toBe(false);
}, 30_000);

test("devices are named after what their browser says", () => {
  expect(deviceName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Safari/537.36 Edg/143.0")).toBe("Windows, Edge");
  expect(deviceName("Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Mobile Safari/537.36")).toBe("Android, Chrome");
  expect(deviceName("curl/8")).toBe("Device");
});
