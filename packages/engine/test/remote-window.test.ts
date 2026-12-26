import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine";
import type { ToShell } from "../src/ui";
import { writePackage } from "../src/workspace";

/** Scripts' windows on the person's other devices (gate.ts, ui.ts). */
const ADDRESS = "https://yenae-pc.example.ts.net";
let dir: string;
let engine: Engine;
let given: { to: string; key: string };
const sent: ToShell[] = [];

const until = async <T>(what: () => T | Promise<T>): Promise<NonNullable<T>> => {
  for (const end = Date.now() + 15_000; ; await Bun.sleep(20)) {
    const got = await what();
    if (got) return got;
    if (Date.now() > end) throw new Error(`Never happened: ${what}`);
  }
};
const headers = (cookie?: string) => ({ host: new URL(ADDRESS).host, "x-yenae-key": given.key, origin: ADDRESS, ...(cookie && { cookie }) });
const ask = (path: string, cookie?: string, body?: unknown) =>
  fetch(`http://${given.to}${path}`, { method: body === undefined ? "GET" : "POST", headers: headers(cookie), body: body === undefined ? undefined : JSON.stringify(body) });

/** Another device's browser: its key, and what it hears about windows. */
async function device() {
  const { url } = engine.remote.invite();
  const res = await ask("/remote/add", undefined, { code: url.split("#add=")[1] });
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  const heard: { label: string; msg: any }[] = [];
  const ws = new WebSocket(`ws://${given.to}/ws`, { headers: headers(cookie) } as any);
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.type === "window") heard.push(m);
  };
  await until(() => ws.readyState === WebSocket.OPEN);
  return {
    id: engine.remote.info().devices.at(-1)!.id,
    cookie,
    ws,
    say: (label: string, msg: object) => ws.send(JSON.stringify({ label, msg })),
    hears: (kind: string, match: object = {}) => until(() => heard.find((m) => m.msg.kind === kind && Object.entries(match).every(([k, v]) => Bun.deepEquals(m.msg[k], v)))),
    heard,
    run: async (script: string) => ((await (await ask("/api/run", cookie, { script })).json()) as { id: string }).id,
    page: async (label: string) => (await (await ask(`/remote/window?label=${label}`, cookie)).json()) as { src: string; ticket: string; url?: string; error?: string },
  };
}
const windowOf = (run: string) => until(() => engine.ui.windows(run)[0]);
const ops = (op: ToShell["op"]) => sent.filter((m) => m.op === op) as any[];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "yenae-remote-window-"));
  process.env.YENAE_REMOTE_HELPER = JSON.stringify([process.execPath, join(import.meta.dir, "fake-helper.ts")]);
  engine = new Engine(join(dir, "data"), { workspace: join(dir, "ws"), port: 0 }, { examples: false });
  engine.ui.attach((m) => {
    sent.push(m);
    if ("req" in m) setTimeout(() => engine.ui.fromShell({ t: "reply", req: m.req }), 5);
  });
  engine.start();
  await engine.scanning;
  const script = (name: string, options: string, then = "") => ({
    exportAs: name,
    file: `${name}.ts`,
    body: `import { defineScript, window } from "@yenae/script";\nexport default defineScript({ name: "${name}", async run() { const w = await window({ ${options} }); ${then} await w.closed; console.log("closed"); } });`,
  });
  writePackage(join(dir, "ws"), "w", [
    script("page", `html: "./w.html", state: { n: 1, text: "</script>" }, api: { add: (n: number) => { w.set({ state: { n } }); return n + 1; } }`),
    script("shared", `id: "s", html: "./w.html", state: { n: 1 }`),
    script("background", `html: "./w.html", runInBackground: true`),
    script("again", `html: "./w.html"`, `w.set({ visible: false }); w.set({ visible: true }); w.focus(); w.set({ title: "Set" });`),
    script("later", `html: "./w.html", visible: false`, `w.set({ visible: true }); w.focus(); w.set({ title: "Set" });`),
    script("site", `url: "https://example.com/"`),
  ]);
  writeFileSync(join(dir, "ws/w/src/scripts/w.html"), "<!doctype html>\n<html><head><title>W</title></head><body>hi</body></html>");
  await engine.rescan();
  expect(engine.scripts.filter((s) => s.error)).toEqual([]);

  const network = join(dir, "data", "remote", "network");
  engine.remote.set(true);
  await until(() => existsSync(join(network, "given.json")));
  await Bun.sleep(50);
  given = JSON.parse(readFileSync(join(network, "given.json"), "utf8"));
  writeFileSync(join(network, "say"), JSON.stringify({ state: "on", address: ADDRESS }));
  await until(() => engine.remote.info().status.step === "on");
}, 60_000);

afterEach(async () => {
  engine.runs.stopAll();
  await until(() => !engine.runs.live.size);
  sent.length = 0;
});

afterAll(async () => {
  delete process.env.YENAE_REMOTE_HELPER;
  engine.stop();
  await Bun.sleep(300);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {}
});

test("two devices show one live window, and each gets the answers to its own calls", async () => {
  const [a, b] = [await device(), await device()];
  const { label } = await windowOf(await a.run("w#page"));
  for (const d of [a, b]) {
    d.say(label, { kind: "hello" });
    expect((await d.hears("state")).msg.state).toEqual({ n: 1, text: "</script>" });
  }
  a.say(label, { kind: "call", id: 1, name: "add", data: 5 });
  expect((await a.hears("reply", { call: 1 })).msg.value).toBe(6);
  await b.hears("state", { state: { n: 5, text: "</script>" } });
  b.say(label, { kind: "call", id: 1, name: "add", data: 8 });
  expect((await b.hears("reply", { call: 1 })).msg.value).toBe(9);
  expect(a.heard.filter((m) => m.msg.kind === "reply")).toHaveLength(1);
  // The computer's own window follows, without getting answers it never asked for.
  expect(ops("window.send").map((m) => m.msg.kind)).toEqual(["state", "state"]);
}, 30_000);

test("a window's page is sandboxed and only served under a ticket, which ends with the device or the window", async () => {
  const d = await device();
  const { label } = await windowOf(await d.run("w#page"));
  expect((await ask(`/remote/window?label=${label}`)).status).toBe(401);
  const { src, ticket } = await d.page(label);
  const page = await ask(src);
  const policy = page.headers.get("content-security-policy")!;
  expect(policy).toStartWith("sandbox ");
  expect(policy).not.toContain("allow-same-origin");
  expect(policy).not.toContain("allow-top-navigation");
  const html = await page.text();
  expect(html).toStartWith("<!doctype html><script>");
  // The state can't end the script it is written in: only the bridge's and the live update's end.
  expect(html.split("</script>")).toHaveLength(3);

  for (const path of ["../../../../../data/settings.json", "..%2f..%2f..%2f..%2f..%2fdata%2fsettings.json", "nothing.js", "constructor", ""]) expect([path, (await ask(`/window/${ticket}/${path}`)).status]).toEqual([path, 404]);
  expect((await ask(src.replace(ticket, "guess"))).status).toBe(404);
  expect((await ask("/_runtime/view.js")).status).toBe(200);
  expect((await ask("/_runtime/..%2f..%2fsettings.json")).status).toBe(404);

  engine.remote.remove(d.id);
  expect((await ask(src)).status).toBe(404);
  const e = await device();
  const again = await e.page(label);
  engine.runs.stopAll();
  await until(() => !engine.runs.live.size);
  expect((await ask(again.src)).status).toBe(404);
  expect((await e.page(label)).error).toBe("This window is closed.");
}, 30_000);

test("a removed device's window stops hearing and telling at once", async () => {
  const [d, other] = [await device(), await device()];
  const { label } = await windowOf(await d.run("w#page"));
  other.say(label, { kind: "hello" });
  d.say(label, { kind: "hello" });
  await d.hears("state");
  engine.remote.remove(d.id);
  try {
    d.say(label, { kind: "call", id: 1, name: "add", data: 77 });
  } catch {}
  other.say(label, { kind: "call", id: 1, name: "add", data: 3 });
  await other.hears("reply");
  expect(other.heard.some((m) => m.msg.state?.n === 77)).toBe(false);
  expect(d.heard).toHaveLength(1);
}, 30_000);

test.each(["w#again", "w#later"])("started on another device, %s stays off the computer's screen until someone there asks for it", async (script) => {
  const d = await device();
  const run = await d.run(script);
  const { label } = await until(() => engine.ui.windows(run).find((w) => w.title === "Set"));
  expect(ops("window.open")[0].options.visible).toBe(false);
  expect(ops("window.focus")).toEqual([]);
  expect(ops("window.set").filter((m) => m.options.visible)).toEqual([]);
  expect(engine.ui.windows(run)).toEqual([{ label, title: "Set", away: true }]);
  engine.ui.show(label);
  expect(ops("window.focus")).toMatchObject([{ label }]);
  expect(engine.ui.windows(run)).toEqual([{ label, title: "Set" }]);

  // At the computer, nothing changes.
  sent.length = 0;
  await windowOf(engine.run("w#page", {}, "manual").id);
  expect(ops("window.open")[0].options.visible).not.toBe(false);
}, 30_000);

test("an open window with an id is taken over from another device where it is", async () => {
  const d = await device();
  const { label } = await windowOf(engine.run("w#shared", {}, "manual").id);
  const second = await d.run("w#shared");
  expect((await windowOf(second)).label).toBe(label);
  expect(ops("window.focus")).toEqual([]);
  expect(engine.ui.windows(second)[0]!.away).toBeUndefined();
}, 30_000);

test("closing it on another device closes it, or hides it when its script runs in the background", async () => {
  const d = await device();
  const run = await d.run("w#page");
  const { label } = await windowOf(run);
  d.say(label, { kind: "hello" });
  await d.hears("state");
  d.say(label, { kind: "close" });
  await d.hears("closed");
  expect((await engine.runs.whenDone(run)).status).toBe("ok");
  expect(ops("window.close")).toMatchObject([{ label }]);

  const back = await d.run("w#background");
  const w = await windowOf(back);
  d.say(w.label, { kind: "hello" });
  d.say(w.label, { kind: "close" });
  await until(() => engine.ui.windows(back)[0]?.hidden);
  expect(engine.runs.live.has(back)).toBe(true);
}, 30_000);

test("a window that shows a website is a link to it", async () => {
  const d = await device();
  const { label, url } = await windowOf(await d.run("w#site"));
  expect(url).toBe("https://example.com/");
  expect(await d.page(label)).toMatchObject({ url: "https://example.com/" });
}, 30_000);
