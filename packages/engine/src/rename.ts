/** Gives a script or a package another name, where its name is written: in its own files. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, type Project, type ScriptInfo } from "./scan";

export function cleanName(input: unknown): string {
  const name = String(input ?? "").replace(/\s+/g, " ").trim();
  if (!name) throw new Error("Give it a name.");
  if (name.length > 80) throw new Error("That name is too long. Use 80 characters or fewer.");
  return name;
}

/** `name: "…"` with a plain string. */
const NAME = /\bname\s*:\s*("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|`(?:[^`\\$]|\\.)*`)/g;
const DEFINE = /\bdefineScript\s*(?:<[^>()]*>)?\(\s*\{/g;

/** The value of a string as written in code, for the escapes a name can have. */
function valueOf(literal: string) {
  return literal
    .slice(1, -1)
    .replace(/\\(?:u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2})|([^ux]))/gi, (_m, long, four, two, char) => (char ? ({ n: "\n", t: "\t", r: "\r" }[char as string] ?? char) : String.fromCodePoint(parseInt(long ?? four ?? two, 16))));
}

/** The ways a file could be changed so that its script is called `to`. One of them is right. */
export function renamedSources(source: string, from: string, to: string): string[] {
  const literal = JSON.stringify(to);
  const replaced = [...source.matchAll(NAME)]
    .filter((m) => valueOf(m[1]!).trim() === from)
    .map((m) => {
      const at = m.index + m[0].length - m[1]!.length;
      return source.slice(0, at) + literal + source.slice(at + m[1]!.length);
    });
  const added = [...source.matchAll(DEFINE)].map((m) => {
    const at = m.index + m[0].length;
    return `${source.slice(0, at)}\n  name: ${literal},${source.slice(at)}`;
  });
  return [...replaced, ...added];
}

/** Changes the name in a script's code. Each try is checked by loading the package, and undone if another thing changed. */
export async function renameScriptFile(script: ScriptInfo, project: Project, to: string) {
  if (script.error) throw new Error("This script can't be opened right now. Fix it first, then rename it.");
  const names = async () => Object.fromEntries((await describe(script.path, project.dir)).map((s) => [s.export, s.meta.name]));
  const want = { ...(await names()), [script.export]: to };
  const source = readFileSync(script.file, "utf8");
  for (const text of renamedSources(source, script.name, to).slice(0, 8)) {
    writeFileSync(script.file, text);
    if (Bun.deepEquals(await names().catch(() => null), want)) return;
    if (readFileSync(script.file, "utf8") !== text) throw new Error("The script's file was changed by something else meanwhile. Try again.");
    writeFileSync(script.file, source);
  }
  throw new Error("This script's name is put together in its code. Ask AI to change it.");
}

/** Sets package.json's `displayName`, keeping how the file is indented. `name` stays: npm has rules for it. */
export function renamePackageFile(project: Project, to: string) {
  const path = join(project.dir, "package.json");
  const text = readFileSync(path, "utf8");
  const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? "  ";
  const { name, displayName: _, ...rest } = JSON.parse(text);
  const next = { ...(name === undefined ? {} : { name }), displayName: to, ...rest };
  writeFileSync(path, JSON.stringify(next, null, indent) + (text.endsWith("\n") ? "\n" : ""));
}
