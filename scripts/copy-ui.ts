/**
 * Puts the built interface next to the engine in the installed app, where the engine serves it
 * to the person's other devices (packages/engine/src/gate.ts). Run after the interface's build.
 */
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";

const desktop = join(import.meta.dir, "..", "apps/desktop");
const to = join(desktop, "src-tauri/resources/engine/ui");
rmSync(to, { recursive: true, force: true });
cpSync(join(desktop, "dist"), to, { recursive: true });
