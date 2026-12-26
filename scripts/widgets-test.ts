/**
 * Uses widgets in the real app on Windows, with a real mouse: the panel, keeping one on top, making
 * it small, dragging it, its taskbar button, and going to another program.
 *
 *   bun scripts/widgets-test.ts [folder for screenshots]
 *
 * Needs the debug app update-test.ts builds. It takes over the mouse and the app's own data, so run
 * it on a machine kept for that (CI).
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dlopen, ptr } from "bun:ffi";

if (process.platform !== "win32" || !process.env.CI) throw new Error("This takes over a Windows machine. It is meant for CI.");

const exe = join(import.meta.dir, "../apps/desktop/src-tauri/target/debug/yenae-script.exe");
const shots = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "yenae-widgets-")));
mkdirSync(shots, { recursive: true });
const data = join(process.env.APPDATA!, "app.yenae.script");
const appLog = Bun.file(join(shots, "app.log"));

const { symbols: user32 } = dlopen("user32.dll", {
  FindWindowW: { args: ["ptr", "ptr"], returns: "u64" },
  FindWindowExW: { args: ["u64", "u64", "ptr", "ptr"], returns: "u64" },
  GetWindow: { args: ["u64", "u32"], returns: "u64" },
  GetWindowRect: { args: ["u64", "ptr"], returns: "i32" },
  IsWindowVisible: { args: ["u64"], returns: "i32" },
  IsIconic: { args: ["u64"], returns: "i32" },
  GetWindowLongW: { args: ["u64", "i32"], returns: "i32" },
  ShowWindow: { args: ["u64", "i32"], returns: "i32" },
  SetForegroundWindow: { args: ["u64"], returns: "i32" },
  SetCursorPos: { args: ["i32", "i32"], returns: "i32" },
  mouse_event: { args: ["u32", "i32", "i32", "u32", "u64"], returns: "void" },
});
const GW_OWNER = 4;
const RESTORE = 9;
const TOPMOST = 0x8;

type Win = { hwnd: bigint; owner: bigint; visible: boolean; minimized: boolean; top: boolean; x: number; y: number; w: number; h: number };
/** Every window with this title. */
function windows(title: string): Win[] {
  const text = Buffer.from(title + "\0", "utf16le");
  const out: Win[] = [];
  for (let hwnd = 0n; (hwnd = BigInt(user32.FindWindowExW(0n, hwnd, null, ptr(text)))); ) {
    const r = new Int32Array(4);
    user32.GetWindowRect(hwnd, ptr(r));
    out.push({
      hwnd,
      owner: BigInt(user32.GetWindow(hwnd, GW_OWNER)),
      visible: !!user32.IsWindowVisible(hwnd),
      minimized: !!user32.IsIconic(hwnd),
      top: !!(user32.GetWindowLongW(hwnd, -20) & TOPMOST),
      x: r[0]!,
      y: r[1]!,
      w: r[2]! - r[0]!,
      h: r[3]! - r[1]!,
    });
  }
  return out;
}
const panel = () => windows("Widgets")[0];
/** A widget's own window, and the frame it is in. */
function widget(title: string) {
  const all = windows(title);
  const p = panel();
  const inner = all.find((w) => all.some((o) => o.hwnd === w.owner) || (p && w.owner === p.hwnd));
  return { all, inner, frame: inner && (all.find((o) => o.hwnd === inner.owner) ?? p) };
}
const inside = (a: Win, b: Win) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;

async function until(what: string, ok: () => unknown, seconds = 20) {
  for (const end = Date.now() + seconds * 1000; !ok(); await Bun.sleep(100))
    if (Date.now() > end) {
      await shot("failed");
      console.error({ panel: panel(), note: windows("Note widget"), clock: windows("Clock widget") });
      throw new Error(`Waited ${seconds} s: ${what}`);
    }
  console.log(`ok: ${what}`);
}
let taken = 0;
async function shot(name: string) {
  await Bun.sleep(700);
  const file = join(shots, `${String(++taken).padStart(2, "0")}-${name}.png`);
  const ps = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; [System.Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$i.Size); $i.Save('${file}')`;
  await Bun.spawn(["powershell", "-NoProfile", "-Command", ps]).exited;
}
const DOWN = 2;
const UP = 4;
async function click(x: number, y: number) {
  user32.SetCursorPos(x, y);
  await Bun.sleep(150);
  user32.mouse_event(DOWN, 0, 0, 0, 0n);
  await Bun.sleep(60);
  user32.mouse_event(UP, 0, 0, 0, 0n);
  await Bun.sleep(400);
}

// ---- two scripts with a window ----
const pkg = join(homedir(), "yenae-scripts/widgets");
mkdirSync(join(pkg, "src/scripts"), { recursive: true });
writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "widgets", type: "module", module: "src/index.ts", dependencies: { "@yenae/script": "file:../.yenae/sdk" } }));
writeFileSync(join(pkg, "src/index.ts"), `export { default as note } from "./scripts/note";\nexport { default as clock } from "./scripts/clock";\n`);
for (const [file, name, icon, body] of [
  ["note", "Note widget", "pen", "<textarea autofocus style='width:100%;height:90vh'>Call the printer shop</textarea>"],
  ["clock", "Clock widget", "timer", "<h1 style='font-size:40px'>18:24</h1>"],
]) {
  writeFileSync(join(pkg, `src/scripts/${file}.html`), body!);
  writeFileSync(
    join(pkg, `src/scripts/${file}.ts`),
    `import { defineScript, window } from "@yenae/script";
export default defineScript({ name: "${name}", icon: "${icon}", async run() { await (await window({ html: "./${file}.html", title: "${name}", size: [300, 200] })).closed; } });\n`,
  );
}
mkdirSync(data, { recursive: true });
writeFileSync(join(data, "widgets.json"), JSON.stringify({ "widgets#note|w1": { spot: "panel" }, "widgets#clock|w1": { spot: "taskbar" } }));

const app = Bun.spawn([exe, "--hidden"], {
  env: { ...process.env, YENAE_BUNDLE_FEED: "http://127.0.0.1:9/a", YENAE_FULL_FEED: "http://127.0.0.1:9/b" },
  stdout: appLog,
  stderr: appLog,
});
async function api(path: string, body: unknown): Promise<any> {
  for (const end = Date.now() + 60_000; ; await Bun.sleep(300)) {
    try {
      const { port, token } = JSON.parse(readFileSync(join(data, "settings.json"), "utf8"));
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      const answer: any = await r.json();
      if (!r.ok) throw new Error(answer.error);
      return answer;
    } catch (e) {
      if (Date.now() > end) throw e;
    }
  }
}

try {
  await api("/api/run", { script: "widgets#note" });
  await until("the widget opens inside the panel", () => {
    const p = panel();
    const { inner } = widget("Note widget");
    return p?.visible && inner?.visible && inner.owner === p.hwnd && inside(inner, p) && p.top;
  }, 60);
  await shot("panel");

  const p = panel()!;
  await click(p.x + p.w - 110, p.y + 26);
  await until("Keep on top moves it to a frame of its own, over other windows", () => {
    const { inner, frame } = widget("Note widget");
    return inner?.visible && frame && frame.hwnd !== p.hwnd && inside(inner, frame) && frame.top && inner.top;
  });
  await until("the panel closes behind it", () => !panel()!.visible);
  await shot("on-top");

  const before = widget("Note widget").frame!;
  user32.SetCursorPos(before.x + 110, before.y + 20);
  await Bun.sleep(150);
  user32.mouse_event(DOWN, 0, 0, 0, 0n);
  for (let i = 1; i <= 20; i++) {
    await Bun.sleep(20);
    user32.SetCursorPos(before.x + 110 - i * 15, before.y + 20 + i * 5);
  }
  user32.mouse_event(UP, 0, 0, 0, 0n);
  await until("dragging its bar moves both", () => {
    const { inner, frame } = widget("Note widget");
    return frame && Math.abs(frame.x - (before.x - 300)) < 20 && inside(inner!, frame);
  });
  await shot("dragged");

  const big = widget("Note widget").frame!;
  await click(big.x + big.w - 86, big.y + 21);
  await until("made small, only its bar is left", () => {
    const { all } = widget("Note widget");
    return all.some((w) => w.visible && w.h < 60) && all.filter((w) => w.visible).length === 1;
  });
  await shot("small");
  const pill = windows("Note widget").find((w) => w.visible)!;
  await click(pill.x + pill.w - 21, pill.y + 21);
  await until("made big again, it is back", () => {
    const { inner, frame } = widget("Note widget");
    return inner?.visible && frame && frame.h > 200 && inside(inner, frame);
  });

  await api("/api/run", { script: "widgets#clock" });
  await until("a widget with a taskbar button opens over the taskbar", () => {
    const { inner, frame } = widget("Clock widget");
    return inner?.visible && frame && inside(inner, frame) && !frame.top && !frame.owner;
  }, 30);
  // From the script to its window, as the person would after starting it.
  user32.SetForegroundWindow(widget("Clock widget").frame!.hwnd);
  await shot("taskbar-button");
  const other = Bun.spawn(["notepad.exe"]);
  await until("in another program, it goes back to its button", () => {
    const { frame, inner } = widget("Clock widget");
    return frame?.minimized && !inner!.visible;
  });
  if (!widget("Note widget").inner!.visible) throw new Error("The one kept on top went away.");
  await shot("other-program");
  user32.ShowWindow(widget("Clock widget").frame!.hwnd, RESTORE);
  await until("its button brings it back", () => {
    const { inner, frame } = widget("Clock widget");
    return !frame!.minimized && inner!.visible && inside(inner!, frame!);
  });
  await shot("back");
  other.kill();

  const kept = widget("Note widget").frame!;
  await click(kept.x + kept.w - 54, kept.y + 21);
  await until("the pin puts it back in the panel", () => {
    const { inner } = widget("Note widget");
    return panel()!.visible && inner?.visible && inner.owner === panel()!.hwnd && inside(inner, panel()!);
  });
  await shot("back-in-panel");
} catch (e) {
  console.error(await appLog.text().catch(() => ""));
  throw e;
} finally {
  app.kill();
}
process.exit(0);
