/**
 * Updates the real app while a script with a window runs, and checks that the script
 * doesn't notice: first a small update, then (on Windows) one with the installer.
 *
 *   bun scripts/update-test.ts
 *
 * Builds debug versions of the app with a throwaway signing key and serves the updates
 * itself. On Linux it needs a display (xvfb-run) and leaves the person's own data alone; on
 * Windows it installs the app for this user, so run it on a machine kept for that (CI).
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { dlopen, ptr } from "bun:ffi";
import { shellId } from "./shell-id";

const windows = process.platform === "win32";
if (windows && !process.env.CI) throw new Error("This installs the app over yours. It is meant for CI.");

const root = join(import.meta.dir, "..");
const desktop = join(root, "apps/desktop");
const work = mkdtempSync(join(tmpdir(), "yenae-update-test-"));
const home = windows ? homedir() : join(work, "home");
const data = windows ? join(process.env.APPDATA!, "app.yenae.script") : join(home, ".local/share/app.yenae.script");
const beats = join(work, "beats.jsonl");
const appLog = Bun.file(join(work, "app.log"));

function run(cmd: string[], cwd: string, env: Record<string, string> = {}) {
  console.log(`$ ${cmd.join(" ")}`);
  const { exitCode } = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "inherit", stderr: "inherit" });
  if (exitCode) throw new Error(`${cmd[0]} exited with ${exitCode}`);
}

async function until<T>(what: string, get: () => T | Promise<T>, seconds = 60): Promise<NonNullable<T>> {
  for (const end = Date.now() + seconds * 1000; ; await Bun.sleep(200)) {
    let failed: unknown;
    const value = await Promise.resolve().then(get).catch((e) => ((failed = e), null));
    if (value) return value;
    if (Date.now() > end) throw new Error(`Waited ${seconds} s: ${what}`, { cause: failed });
  }
}

// ---- build the versions ----
const keyFile = join(work, "test.key");
run(["bun", "x", "tauri", "signer", "generate", "--ci", "-p", "", "-w", keyFile], desktop);
const signing = { TAURI_SIGNING_PRIVATE_KEY: readFileSync(keyFile, "utf8"), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" };
const pubkey = readFileSync(`${keyFile}.pub`, "utf8");

function build(version: string) {
  const config = join(work, `${version}.json`);
  writeFileSync(config, JSON.stringify({ version, plugins: { updater: { pubkey } } }));
  run(["bun", "x", "tauri", "build", "--debug", ...(windows ? ["--features", "no-console", "--bundles", "nsis"] : ["--no-bundle"]), "--config", config], desktop, signing);
  if (!windows) return join(desktop, "src-tauri/target/debug/yenae-script");
  const setup = join(desktop, `src-tauri/target/debug/bundle/nsis/Yenae Script_${version}_x64-setup.exe`);
  cpSync(setup, join(work, `${version}-setup.exe`));
  cpSync(`${setup}.sig`, join(work, `${version}-setup.exe.sig`));
  return join(work, `${version}-setup.exe`);
}

const first = build("90.0.1");
const full = windows ? build("90.0.3") : null;
run(["bun", "scripts/bundle.ts", "90.0.2", work], root);
const zip = join(work, "yenae-bundle-90.0.2.zip");
run(["bun", "x", "tauri", "signer", "sign", zip], desktop, signing);

// ---- the feeds, each empty until its turn ----
const offered = { small: false, full: false };
const feeds = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const { pathname, origin } = new URL(req.url);
    const feed = (version: string, target: string, file: string) =>
      Response.json({ version, notes: "- Test", pub_date: new Date().toISOString(), platforms: { [target]: { url: `${origin}/${file}`, signature: readFileSync(join(work, `${file}.sig`), "utf8") } } });
    if (pathname === "/bundle.json" && offered.small && !offered.full) return feed("90.0.2", `bundle-${shellId()}`, "yenae-bundle-90.0.2.zip");
    if (pathname === "/latest.json" && offered.full) return feed("90.0.3", "windows-x86_64", "90.0.3-setup.exe");
    const file = Bun.file(join(work, pathname.slice(1)));
    return /\.(zip|exe)$/.test(pathname) ? new Response(file) : new Response(null, { status: 404 });
  },
});

// ---- a script with a window: both leave a trace every moment ----
const pkg = join(home, "yenae-scripts/beat");
mkdirSync(join(pkg, "src/scripts"), { recursive: true });
writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "beat", type: "module", module: "src/index.ts", dependencies: { "@yenae/script": "file:../.yenae/sdk" } }));
writeFileSync(join(pkg, "src/index.ts"), `export { default } from "./scripts/beat";\n`);
writeFileSync(
  join(pkg, "src/scripts/beat.ts"),
  `import { appendFileSync } from "node:fs";
import { defineScript, window } from "@yenae/script";
const beat = (from: string) => appendFileSync(${JSON.stringify(beats)}, JSON.stringify({ from, pid: process.pid, at: Date.now() }) + "\\n");
export default defineScript({ name: "Beat", async run() {
  setInterval(() => { beat("script"); console.log("beat"); }, 100);
  await window({ html: "./small.html", title: "Minimized window" });
  await window({ html: "./large.html", title: "Maximized window" });
  await window({ html: "./beat.html", title: "Beat window", size: [320, 240], state: {}, api: { seen: (view: string) => beat(view) } });
} });\n`,
);
writeFileSync(join(pkg, "src/scripts/beat.html"), `<p>Beating</p><script>const id = "view-" + Math.random(); setInterval(() => yenae.api.seen(id), 200);</script>`);

// One file each: opening the same file again shows the same window.
writeFileSync(join(pkg, "src/scripts/small.html"), `<p>Out of the way</p>`);
writeFileSync(join(pkg, "src/scripts/large.html"), `<p>All over the screen</p>`);

/** What Windows says of the windows on the screen. */
const user32 =
  windows &&
  dlopen("user32.dll", {
    FindWindowW: { args: ["ptr", "ptr"], returns: "u64" },
    IsIconic: { args: ["u64"], returns: "i32" },
    IsZoomed: { args: ["u64"], returns: "i32" },
    GetWindowTextW: { args: ["u64", "ptr", "i32"], returns: "i32" },
    IsWindowVisible: { args: ["u64"], returns: "i32" },
    ShowWindow: { args: ["u64", "i32"], returns: "i32" },
    GetForegroundWindow: { args: [], returns: "u64" },
  }).symbols;
function find(title: string) {
  if (!user32) throw new Error("Windows only");
  // Named, so it isn't freed before Windows has read it.
  const text = Buffer.from(title + "\0", "utf16le");
  const hwnd = user32.FindWindowW(null, ptr(text));
  return { user32, hwnd: text.length ? hwnd : 0n };
}
const MINIMIZE = 6;
const MAXIMIZE = 3;
function show(title: string, how: number) {
  const { user32, hwnd } = find(title);
  user32.ShowWindow(hwnd, how);
}
/** The title of the window the person is in. */
function inFront() {
  const { user32 } = find("");
  const text = Buffer.alloc(512);
  return text.toString("utf16le", 0, 2 * user32.GetWindowTextW(user32.GetForegroundWindow(), ptr(text), 256));
}
function look(title: string) {
  const { user32, hwnd } = find(title);
  return { open: !!hwnd, visible: !!user32.IsWindowVisible(hwnd), minimized: !!user32.IsIconic(hwnd), maximized: !!user32.IsZoomed(hwnd) };
}

interface Beat {
  from: string;
  pid: number;
  at: number;
}
const beatsSince = (at: number): Beat[] => (existsSync(beats) ? readFileSync(beats, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((b: Beat) => b.at >= at) : []);
const viewSince = (at: number) => beatsSince(at).findLast((b) => b.from !== "script")?.from;

// ---- the app ----
async function api(path: string, body?: unknown) {
  const { port, token } = JSON.parse(readFileSync(join(data, "settings.json"), "utf8"));
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000) });
  const answer: any = await r.json();
  if (!r.ok) throw new Error(answer.error);
  return answer;
}
const running = async (id: string) => (await api("/api/run/get?id=" + id)).status === "running";
const hostPids = () => readdirSync(join(data, "hosts")).filter((f) => f.endsWith(".json"));

let exe = first;
if (windows) {
  run([first, "/S"], work);
  exe = join(process.env.LOCALAPPDATA!, "Yenae Script", "yenae-script.exe");
}
const app = Bun.spawn([exe, "--hidden"], {
  cwd: work,
  env: {
    ...process.env,
    ...(windows ? {} : { HOME: home, XDG_DATA_HOME: join(home, ".local/share"), XDG_CONFIG_HOME: join(home, ".config") }),
    YENAE_CHECK_SECS: "3",
    YENAE_BUNDLE_FEED: new URL("bundle.json", feeds.url).href,
    YENAE_FULL_FEED: new URL("latest.json", feeds.url).href,
  },
  stdout: appLog,
  stderr: appLog,
});

/** The script's own beats never pause, whatever the app does. */
function checkBeats(from: number, pid: number) {
  const script = beatsSince(from).filter((b) => b.from === "script");
  const longest = Math.max(...script.slice(1).map((b, i) => b.at - script[i]!.at));
  if (script.some((b) => b.pid !== pid)) throw new Error("The script was started again.");
  if (longest > 3000) throw new Error(`The script stood still for ${longest} ms.`);
  return `${script.length} beats, longest gap ${longest} ms`;
}

try {
  await until("the engine is up", () => api("/api/state"), 90);
  const { id } = await until("the script starts", () => api("/api/run", { script: "beat" }), 60);
  const view = await until("its window talks to it", () => viewSince(0), 60);
  const pid = beatsSince(0)[0]!.pid;
  const start = Date.now();

  offered.small = true;
  await until("the small update applies", () => JSON.parse(readFileSync(join(data, "bundles/current.json"), "utf8")).version === "90.0.2", 120);
  let after = Date.now();
  await until("the new engine has the run", () => running(id));
  const still = await until("the window talks to it again", () => viewSince(after + 500));
  if (still !== view) throw new Error("A small update closed the script's window.");
  console.log(`ok: small update. ${checkBeats(start, pid)}`);

  if (full) {
    for (const [title, how, state] of [["Maximized window", MAXIMIZE, "maximized"], ["Minimized window", MINIMIZE, "minimized"]] as const)
      await until(`the ${title} is ${state}`, () => {
        const now = look(title);
        if (!now[state]) {
          console.log(title, now);
          show(title, how);
        }
        return now[state];
      }, 10);
    // The person is in another program when the update comes.
    const other = Bun.spawn(["notepad.exe"]);
    await until("another program is in front", () => /notepad/i.test(inFront()), 20);
    const titles = new Set<string>();
    const watching = setInterval(async () => {
      const p = Bun.spawn(["powershell", "-NoProfile", "-Command", "Get-Process | Where-Object MainWindowTitle | ForEach-Object MainWindowTitle"]);
      for (const t of (await new Response(p.stdout).text()).split(/\r?\n/)) if (t.trim()) titles.add(t.trim());
    }, 1000);
    const fronts: string[] = [];
    const watchingFront = setInterval(() => {
      const title = inFront();
      if (title !== fronts.at(-1)) fronts.push(title);
    }, 20);
    offered.full = true;
    await until("the app goes, for the installer", () => app.exitCode !== null, 180);
    after = Date.now();
    const back = await until("the window is back", () => viewSince(after + 1000), 180);
    console.log(`the window was back ${Date.now() - after} ms after the app went`);
    if (back === view) throw new Error("The window can't have outlived the app.");
    await until("the new engine has the run", () => running(id));
    await Bun.sleep(2000);
    clearInterval(watching);
    clearInterval(watchingFront);
    const now = { main: look("Yenae Script"), beat: look("Beat window"), small: look("Minimized window"), large: look("Maximized window") };
    console.log("after:", now);
    console.log("in front, in turn:", fronts);
    if (!/notepad/i.test(inFront())) throw new Error("The update took the person out of their program.");
    if (now.main.visible) throw new Error("The main window opened by itself.");
    if (!now.beat.visible || now.beat.minimized) throw new Error("The script's window didn't come back.");
    if (!now.small.minimized || !now.small.visible) throw new Error("The minimized window didn't come back minimized.");
    if (!now.large.visible || !now.large.maximized) throw new Error("The maximized window didn't come back maximized.");
    other.kill();
    console.log("windows seen:", [...titles]);
    if ([...titles].some((t) => /setup|install/i.test(t))) throw new Error("The installer showed a window.");
    console.log(`ok: full update. ${checkBeats(start, pid)}`);
  }

  // Quitting is no update: the script ends with the app.
  if (windows) run(["taskkill", "/IM", "yenae-script.exe", "/F"], work);
  else app.kill();
  await until("the script ends with the app", () => !beatsSince(Date.now() - 2000).length, 30);
  await until("nothing is left behind", () => !hostPids().length, 15);
  console.log("ok: quitting ends the script");
} catch (e) {
  console.error(await appLog.text().catch(() => ""));
  console.error(existsSync(join(data, "engine.log")) ? readFileSync(join(data, "engine.log"), "utf8") : "no engine.log");
  throw e;
} finally {
  app.kill();
  feeds.stop(true);
  if (!windows) rmSync(work, { recursive: true, force: true });
}
process.exit(0);
