# Working on Yenae Script

The owner's standing preferences for any agent working here.

- **Goal over effort.** An AI does the implementation, so effort is not a reason to pick a weaker option. Recommend what best serves the goal; only rule something out when it is unnecessarily complex for a small gain.
- **Ease of use first.** It must be simple for non-technical people: plain words, few knobs, details on request.
- **Concise UI text.** Nothing scrolls sideways (check 1040x700 and 390x844, light and dark).
- **Check UI changes with Playwright screenshots** before calling them done.
- **Self-contained app.** Never rely on anything installed on the user's machine (Bun ships with the app).
- **Windows is the main platform**, Linux second; macOS is not built yet.
- **Avoid installer updates.** A change under `apps/desktop/src-tauri` or to the Bun version makes every installed app close for the installer. Do it only when the change needs it, and then bring the routine library updates along (see docs/release.md).
- **IDs are TypeIDs.** A new kind of database record gets an id like `run_01h455vb4pex5vsknk084sn02q` (`packages/engine/src/ids.ts`). Existing ids stay as they are.
- **Before pushing:** `bun run lint`, `bun run typecheck` (tsrs, with TypeScript's own checker as the fallback) and `bun run test`.
- **Work on a branch and open a pull request.** Merge it once its checks are green. Merging releases the app, so a change people will notice needs the owner's OK first.
