# Yenae Script

A small desktop app for your own TypeScript scripts. Pick a script, fill in its form, run it, and watch the output. Scripts can ask questions while they run, show tables and markdown, open their own windows, add a tray icon or a global hotkey, and run on a schedule from the tray. Each script is a card that says what it does, grouped by its package. The tray's right-click menu runs any script, grouped the same way. Click one and its form opens beside the list. Anything that needs you, a question waiting for an answer or a schedule that failed, shows at the top in plain words. Local agents (Claude Code, Codex, …) can write and run scripts through its MCP server.

## How scripts are organised

Your scripts folder (default `~/yenae-scripts`, changeable in Settings) holds packages. A package is a folder with a `package.json`, a normal TypeScript project; its entry (`main`, usually `src/index.ts`) exports the scripts, and every `defineScript` it exports is one script in the app (`photo-tools` for the default export, `photo-tools#rename` for a named one):

```
yenae-scripts/
  photo-tools/
    package.json          # "main": "src/index.ts", dependencies
    src/
      index.ts            # export { default } from "./scripts/resize"; export { default as rename } from "./scripts/rename";
      scripts/resize.ts
      scripts/rename.ts
      lib/                # shared code
  AGENTS.md               # conventions, read by agents
  .mcp.json               # points agents at the app's MCP server
```

The app runs `bun install` in a package when its `package.json` changes. Scripts in an older layout (loose files, or packages with a `scripts/` folder and no entry) aren't read; the app offers to have your agent convert them, and the agent records old → new ids in `.yenae/moves.json` so history, schedules and presets follow.

**Renaming:** a script's **Rename…** (in its "…" menu) changes the `name` in its code, and the pencil beside a package changes `displayName` in its `package.json`. The script's id stays the same, and history, schedules, presets and window places are filed under that id. The id also stays when you rename a package's folder, a script's file or its export yourself: each package folder holds its id in `.yenae-id`, and the app recognises a script by its export, name or file (`packages/engine/src/identity.ts`). A copied folder gets an id of its own.

```ts
import { defineScript, ask, show } from "@yenae/script";

export default defineScript({
  name: "Update unpacked extension",
  params: { zipUrl: { label: "Zip URL" }, target: { type: "folder", label: "Extension folder" } },
  icon: "download",                    // the tile icon (see ICONS in the SDK)
  schedule: { every: "10m" },          // or { cron: "0 9 * * 1-5" }; suggested, switched on in the app
  async run({ params: { zipUrl, target } }) {
    if (!(await ask({ type: "boolean", label: `Mirror into ${target}?` }))) return;
    show({ markdown: "**Done**" });
  },
});
```

The SDK is eight functions, each taking one options object: `defineScript`, `ask`, `show`, `window`, `tray`, `hotkey`, `notify` and `clipboard` (`await clipboard()` reads, `await clipboard({ text })` copies). `params` and `ask` share the same plain field objects (`{ type, label, default, options, … }`), typed from what you write. A window shows a React view (`window({ view: "./timer.tsx", state, api })`; the view uses `useScript()` from `@yenae/script/view`), and with an `id` the script's next run updates the open window instead of adding another; the app ships React, its theme and shadcn-style components, so a package with a view installs nothing. The app's shell serves windows from disk through its own `yenae` scheme and passes messages over the engine's stdin and stdout: no extra ports. Scripts written for the older API (field builders, `ask.text`, `show.table`, `page`, `actions`) are flagged in the app, which offers to have your agent update them (`AGENTS.md` has the mapping).

A file without `defineScript` runs top to bottom with no form. The app groups scripts by package: put scripts that belong together in one package. The app writes the full API into `AGENTS.md` in your scripts folder (source: `packages/engine/src/workspace.ts`).

## Agents

- **MCP:** the app serves MCP at `http://127.0.0.1:47321/mcp` (token in `.mcp.json`). Settings → **Use with your AI apps** connects Claude Code, Claude Desktop, Codex, Grok Build, Cursor, VS Code (Copilot) and OpenCode in one click, or shows the steps (`packages/engine/src/ai-clients.ts`). Claude Desktop goes through `.yenae/mcp-bridge.js`, run by the bundled Bun. Tools: `guide`, `list_scripts`, `read_file`, `write_file`, `run_script`, `answer_question`, `get_run`, `stop_run`, `list_runs`, `set_schedule`.
- **Agents:** New script, asking for a change and "Fix it" run the person's own coding agent (Claude Code, Codex, Grok Build, OpenCode or T3 Code, whichever is installed) headless in the scripts folder: no terminal window. A small picker beside each ask box chooses the agent, its model and its effort ("Default" leaves the agent's own setting), remembered on that computer per agent. Models come from the agent where it can list them (`codex debug models`, `opencode models`, `grok models`); Claude Code uses its aliases (Opus, Sonnet…). T3 Code runs the work as one of its threads (`t3 thread start … --wait --json`), so T3 Code has to be open. Asking for another change or fix while one is under way passes it to the agent already working on that script. Its steps and summary stream into the script's panel as a run, Stop ends it, and History keeps it (`packages/engine/src/agents.ts`). Yenae Script has no agent of its own.

## Remote access

Settings → **Use it on your other devices** opens the app on your phone or another computer. Turn it on, sign in to Tailscale once on the page that opens, then scan the code under **Add a device**. The other device needs the Tailscale app, signed in to the same account.

- **Two locks.** The app is reachable only inside your own Tailscale network, on https, never from the open internet. Each device also needs its own key, which it gets from a one-time code made on this computer and which you can take back.
- **What a device can do:** run, schedule, write and change scripts. The app doesn't offer it this computer's settings, AI apps' keys or remote access itself. But scripts can do anything on this computer, so trust an added device like someone sitting at it. Removing one ends its access at once; scripts and schedules it changed stay as they are, so check those if a device was stolen. Scripts' windows open on the device too (below).
- **As an app:** it is a web page, and the other device can keep it with its own icon and window: “Install” on Android and in Chrome or Edge, “Add to Home Screen” on an iPhone or iPad. Nothing comes from an app store, and it still needs your computer to be on.
- **How it works:** the engine downloads a helper program (`remote/`, about 9 MB, built on Tailscale's `tsnet`) the first time and checks it against the fingerprint it was built with. The helper joins your network and passes requests to `packages/engine/src/gate.ts` on `127.0.0.1`.
- **Scripts' windows:** the same live window can show on the computer and on devices at once. A script started on a device shows its windows there, and they stay off the computer's screen until someone picks them there. Each runs in a sandbox that can talk to its own script, not to the app (`packages/engine/src/bridge.ts`, `apps/desktop/src/ScriptWindow.tsx`). Tray icons, hotkeys, notifications and "keep on top" stay on the computer.

## Layout

| Path | What |
| --- | --- |
| `packages/sdk` | `@yenae/script`, the API scripts import (no dependencies), and `@yenae/script/view` for windows. |
| `packages/engine` | Bun process: finds scripts, runs them, history (SQLite), schedules, HTTP API, MCP. |
| `apps/desktop` | Tauri 2 shell (tray, hotkey, autostart, scripts' windows in `src-tauri/src/script_ui.rs`) and the React UI. |
| `remote` | The remote-access helper (Go). |
| `examples/workspace` | Example packages, including the Chrome extension updater. |
| `scripts/prepare.ts` | Builds the engine and the script windows' runtime, and downloads the pinned Bun that the app ships. |

How it fits together: the Tauri app starts the bundled Bun with the engine and talks to it over `127.0.0.1` with a token. The engine starts each run as `bun runner.js run <script>` in the package folder. Prompts and results go over Bun's IPC channel, so `console.log` stays plain output. To read a script's form, the engine imports it in "describe" mode, which never calls `run`.

## Develop

Needs Bun 1.3+ and, for the desktop shell, Rust and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

```sh
bun install
bun run dev:engine        # engine on :47321 using examples/workspace
bun run dev:ui            # UI at http://localhost:1420/?token=<token from .dev-data/settings.json>
bun run app:dev           # the real desktop app
bun run test              # engine, SDK and example tests
bun run typecheck         # tsrs, with TypeScript's own checker as the fallback
bun run lint
bun run app:build         # installer for this OS
```

Hotkey: `Ctrl+Shift+Space` (`Cmd+Shift+Space` on macOS) shows or hides the window. Closing the window keeps the app in the tray so schedules keep running.

**Windows:** what a script opens is a window, wherever it shows. Click the tray icon while one is open and the windows panel opens by the clock, with a tab for each; one click switches between them. **Keep on top** takes a window out of the panel and holds it over your other windows, where you can drag it or make it a small bar. The "…" menu gives it a taskbar button of its own (Windows) or puts it back in a normal window. The app remembers where each one goes. Linux on Wayland keeps normal windows, because apps can't place windows there (`src-tauri/src/widgets.rs`, where such a window is still called a widget).

## Install, update, uninstall

**[Download for Windows](https://github.com/eyueldk-labs/yenae-script/releases/latest/download/Yenae-Script-Setup.exe)** (or the [download page](https://eyueldk-labs.github.io/yenae-script/); Linux: [AppImage](https://github.com/eyueldk-labs/yenae-script/releases/latest/download/Yenae-Script.AppImage), [.deb](https://github.com/eyueldk-labs/yenae-script/releases/latest/download/yenae-script.deb)). The setup asks you to press Install, then offers to open the app. Updates download by themselves and apply on their own while the window is closed; most are a small bundle that installs in seconds. Running scripts carry on through them. Uninstall from Windows Settings → Apps. See [docs/release.md](docs/release.md) for making releases.

## Status

Built and tested on Linux. Windows and macOS builds have not been run yet; see [docs/release.md](docs/release.md).
