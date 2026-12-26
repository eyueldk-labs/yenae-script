# Releases

The workflow is [`.github/workflows/release.yml`](../.github/workflows/release.yml). It releases every main commit whose checks all pass, so merged work reaches installed apps on its own.

## One-time setup

1. **Make the repository public.** Installed apps check `https://github.com/eyueldk-labs/yenae-script/releases/latest/download/latest.json` for new versions, which only works for a public repository.
2. **Add the signing key.** Settings → Secrets and variables → Actions → New repository secret, named `TAURI_SIGNING_PRIVATE_KEY`, holding the private key (it has no password). Keep a copy somewhere safe: installed apps only accept updates signed with this key, so losing it means everyone reinstalls by hand. The matching public key is `plugins.updater.pubkey` in `apps/desktop/src-tauri/tauri.conf.json`. To make a new pair: `bun x tauri signer generate --ci -p "" -w yenae-updater.key` (then update the pubkey and the secret).

## Make a release

- **By itself (the usual way):** once every check on a new main commit is green (`ci`, and `shell`, `update` and `remote` when they ran), the release workflow starts on that exact commit. The version is the last release plus one patch (0.7.1 → 0.7.2) and the notes are the commit titles since then, leaving out housekeeping (`chore:`, `ci:`, `docs:` and the like). A red check, a commit that main has already moved past, a commit already released, or changes only to CI or docs (`.github/`, `docs/`, `site/`, `*.md`) are skipped. Docs-only changes don't run the checks, so they don't release.
- **From GitHub, for a bigger version or hand-written notes:** Actions → release → Run workflow. Type the new version (e.g. `0.8.0`) and what's new in plain words, lines separated by `|` (e.g. `Faster start | Clearer error messages`). Left empty, the version is the last plus one patch and the notes are the commit titles.
- **With a tag:** `git tag v0.2.0` then `git push origin v0.2.0` (notes from commit titles).

Each release needs a higher version than the last. The notes show in the app once, as "Updated to 0.2.0 · What's new", so write them for the people using it.

The workflow:

1. **gate** decides whether to release and which commit. However it starts, only a commit of `main` whose every check passed is released (`scripts/checks-passed.sh`); by hand or by tag it fails otherwise.
2. **prepare** opens a draft release `v<version>` with the notes.
3. **test** runs the type check and tests on Linux and Windows, next to the builds. If it fails, nothing is published.
4. **build** makes the Windows `.exe` setup and the Linux `.AppImage` and `.deb`, signed for the updater, into the draft.
5. **publish** builds the small update (engine + interface, `yenae-bundle-<version>.zip`, about 230 KB), signs it, writes `bundle.json`, and adds fixed-name copies of the installers, all in the draft. It checks the draft (`scripts/live-check.ts`: versions, signatures, and that the update's engine starts and runs a script), publishes those same files, and checks them again at the addresses apps use. If that last check fails, the release before becomes the newest again and the run goes red. Nothing is visible to installed apps until the draft has passed.

There is no `release` branch: installed apps pull from GitHub Releases, and each release's tag names the exact commit that was tested.

## Updates

Installed apps check a few seconds after they start and every six hours. There are two kinds:

- **Small** (most releases): `bundle.json` lists the release's bundle under `bundle-<shell id>`. The shell ID (`scripts/shell-id.ts`) is a fingerprint of everything a bundle can't replace: the Rust shell, its config, icons, installer files and the bundled Bun. An app whose shell matches downloads the bundle, checks its signature, unpacks it into its data folder, restarts the engine from it and reloads the window from it. No installer runs.
- **Full**: when the shell changed, the app downloads the signed installer (`latest.json`) and runs it quietly; the app reopens as it was (in the tray or with its window).

Either way, updates download in the background and **running scripts carry on through them**. Scripts run in a process of their own (`packages/engine/src/host.ts`), on a copy of Bun in the app's data folder, so neither the engine's restart nor the installer touches them. The engine leaves its notes on the running scripts there and the next engine picks them up, with everything printed or asked in between. In a small update scripts' windows, tray icons and hotkeys stay; in a full one they close with the app and come back where they were, without taking the focus. What someone had typed in such a window and not sent to the script is lost.

An update applies by itself when the person won't notice: while the main window is hidden and, for a full one, no script window is showing or (on Windows) nobody has touched the keyboard or mouse for five minutes. Or they press "Restart to update". It waits only while an agent is writing a script, a script is just starting, or an AI app is waiting for an answer.

If a new version's engine or window doesn't start, the app goes back to the version before, scripts included, and never tries that one again. If the app doesn't come back within ten minutes, the scripts end.

### Keep full updates rare

A full update closes the app for a moment, so a change to the shell should be worth it. The `ci` check warns on a pull request that makes the next release a full one. Dependabot opens only security updates for the shell; when a change needs the installer anyway, run `cargo update` in `apps/desktop/src-tauri` and bring the routine ones along.

Waiting for the next full update: the shell still says "Widgets" where the app now says "Windows" (the Linux tray menu in `lib.rs`, "Move to the widgets panel" and the panel's title in `widgets.rs`).

### The remote-access helper

It isn't in the app: the engine downloads it from the release `remote-<id>` when someone turns remote access on. `packages/engine/src/remote-helper.json` holds the id and fingerprints, and the release workflow makes that release when it isn't there yet. After changing anything in `remote/`, run `bun scripts/remote-helper.ts out` and commit the JSON; the `remote` check fails otherwise. Don't delete old `remote-` releases: installed apps still point at them.

### Testing updates

`bun scripts/update-test.ts` builds the app, updates it while a script with a window runs, and checks that the script goes on. The `update` workflow runs it on Windows and Linux after a merge, and a release waits for it. On Windows it then runs `bun scripts/widgets-test.ts`, which uses the widgets with a real mouse and keeps the screenshots.

To try one by hand, a debug build (`bun x tauri build --debug --no-bundle`) accepts `YENAE_BUNDLE_FEED=http://127.0.0.1:8787/bundle.json`, `YENAE_FULL_FEED=http://127.0.0.1:8787/latest.json` and `YENAE_CHECK_SECS=10`.

## Download links

These always get the newest release:

- Windows: `https://github.com/eyueldk-labs/yenae-script/releases/latest/download/Yenae-Script-Setup.exe`
- Linux: `.../latest/download/Yenae-Script.AppImage` and `.../latest/download/yenae-script.deb`

The download page (`site/`) is published to GitHub Pages by `.github/workflows/pages.yml` whenever it changes.

## Install and uninstall

- **Windows:** the setup is short and deliberate: one page says what Yenae Script is and what installing does, with an **Install** button (no folder or other choices; it installs for the current user and adds Start menu and desktop shortcuts); it ends on a page with a ticked **Open Yenae Script** and **Finish**. A new scripts folder starts with two example scripts. Uninstall from Settings → Apps → Installed apps → Yenae Script; the uninstaller stops the app and its bundled Bun, removes "Start with Windows", and offers to delete app data (history, settings). Your scripts folder is never touched.
- **Linux:** `sudo apt remove yenae-script` for the `.deb`; delete the file for the `.AppImage`.
- The installer is a copy of Tauri's NSIS template with the folder page removed and the welcome and finish pages rewritten (`apps/desktop/src-tauri/windows/installer.nsi`). Refresh it from Tauri when upgrading `@tauri-apps/cli`.

## What's verified

- Engine, SDK and examples: tested on Linux (`bun test`), including running scripts, prompts, stop, schedules and MCP.
- UI: checked in Chromium at desktop and phone widths, light and dark.
- Tauri shell: builds a Linux `.deb` and `.AppImage` here (bundled Bun and engine included).
- Small updates: tested end to end in a Linux debug build on a virtual display (applies by itself while hidden, "Restart to update" while open, rollback from a broken bundle, interface served from the bundle).
- Windows: v0.1.0 built and installed; engine tests pass on Windows CI.
- **Not verified yet on Windows** (check by hand):
  - the installer's Install button and "Open Yenae Script" on the last page
  - a full update installs quietly and reopens the app
  - uninstall removes "Start with Windows" and stops the bundled Bun
  - the bundled `bun.exe` starts and the window shows scripts
  - Browse buttons on file and folder inputs open the Windows picker
  - Stop ends a script and anything it started (uses `taskkill /T`)
  - "Edit with Claude Code" opens a terminal (Windows Terminal if installed, else `cmd`)
  - Start with Windows, then reboot: the app starts in the tray and schedules run
  - the tray tooltip says "1 needs you" when a schedule fails
  - `Ctrl+Shift+Space` shows the window with the cursor in search
  - clicking the tray icon opens and closes the widgets panel by the clock
  - a widget's taskbar button can be pinned, shows its script's icon, and starts the script after a restart

Code signing is left out. Unsigned Windows installers show a SmartScreen warning ("More info → Run anyway").
