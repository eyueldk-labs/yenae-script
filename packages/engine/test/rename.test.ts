import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine";
import { renamedSources } from "../src/rename";
import { writePackage } from "../src/workspace";

const open: { engine: Engine; root: string }[] = [];
afterEach(async () => {
  for (const { engine } of open) engine.stop();
  await Bun.sleep(200);
  for (const { root } of open.splice(0))
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {}
});

const body = (name: string) => `import { defineScript } from "@yenae/script";\nexport default defineScript({ name: ${JSON.stringify(name)}, run() { console.log("hi"); } });\n`;

/** An engine with a package "photos" holding "resize" and "sort". */
async function start(root = mkdtempSync(join(tmpdir(), "yenae-rename-"))) {
  const ws = join(root, "ws");
  const engine = new Engine(join(root, "data"), { workspace: ws, port: 0 }, { examples: false });
  open.push({ engine, root });
  engine.start();
  await engine.scanning;
  if (!existsSync(join(ws, "photos"))) {
    writePackage(ws, "photos", [
      { exportAs: "resize", file: "resize.ts", body: body("Resize") },
      { exportAs: "sort", file: "sort.ts", body: body("Sort") },
    ]);
    await engine.rescan();
  }
  return { root, ws, engine };
}

/** Gives a script something of everything the app keeps for one. */
async function use(engine: Engine, id: string) {
  await engine.runs.whenDone(engine.run(id, {}, "manual").id);
  engine.setSchedule(id, "0 9 * * *", {}, true);
  engine.setPresets(id, [{ name: "Small", values: {} }]);
  engine.setStartup(id, true);
}

function expectKept(engine: Engine, id: string) {
  const st = engine.state();
  expect(st.scripts.some((s) => s.id === id)).toBe(true);
  expect(st.lastRuns[id]?.status).toBe("ok");
  expect(st.schedules.find((s) => s.script === id)?.enabled).toBe(true);
  expect(st.presets[id]?.[0]?.name).toBe("Small");
  expect(st.startup).toContain(id);
}

const edit = (path: string, from: string, to: string) => writeFileSync(path, readFileSync(path, "utf8").replace(from, to));
const idsOf = (engine: Engine) => Object.fromEntries(engine.scripts.map((s) => [s.name, s.id]));

test("renaming in the app changes the names shown and nothing else", async () => {
  const { engine, ws } = await start();
  await use(engine, "photos#resize");
  await engine.renameScript("photos#resize", '  Make "tiny"  photos ');
  await engine.renamePackage("photos", "My Photos & more");

  expect(engine.script("photos#resize").name).toBe('Make "tiny" photos');
  expect(engine.script("photos#sort").name).toBe("Sort");
  expect(engine.state().projects).toEqual([{ id: "photos", name: "My Photos & more" }]);
  expect(JSON.parse(readFileSync(join(ws, "photos/package.json"), "utf8")).name).toBe("photos");
  expectKept(engine, "photos#resize");
  const run = engine.run("photos#resize", {}, "manual");
  expect((await engine.runs.whenDone(run.id)).status).toBe("ok");

  expect(engine.renameScript("photos#resize", "  ")).rejects.toThrow("Give it a name");
}, 60_000);

test("a name put together in code is left alone, and says so", async () => {
  const { engine, ws } = await start();
  const file = join(ws, "photos/src/scripts/sort.ts");
  edit(file, '"Sort"', '["Sort", "photos"].join(" ")');
  await engine.rescan();
  const before = readFileSync(file, "utf8");
  await expect(engine.renameScript("photos#sort", "Other")).rejects.toThrow("Ask AI");
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(engine.script("photos#sort").name).toBe("Sort photos");
}, 60_000);

test("a script keeps everything when its folder, file and export are renamed, also while the app is closed", async () => {
  const { engine, ws, root } = await start();
  await use(engine, "photos#resize");

  renameSync(join(ws, "photos"), join(ws, "pictures"));
  await engine.rescan();
  expect(idsOf(engine)).toEqual({ Resize: "photos#resize", Sort: "photos#sort" });
  expectKept(engine, "photos#resize");
  expect(engine.script("pictures#resize").id).toBe("photos#resize");
  expect((await engine.runs.whenDone(engine.run("photos#resize", {}, "manual").id)).status).toBe("ok");

  engine.stop();
  renameSync(join(ws, "pictures/src/scripts/resize.ts"), join(ws, "pictures/src/scripts/shrink.ts"));
  edit(join(ws, "pictures/src/index.ts"), 'default as resize } from "./scripts/resize"', 'default as shrink } from "./scripts/shrink"');
  const again = (await start(root)).engine;
  expect(idsOf(again)).toEqual({ Resize: "photos#resize", Sort: "photos#sort" });
  expectKept(again, "photos#resize");

  // The names it had are free again, for scripts of their own.
  writePackage(ws, "photos", [{ exportAs: "resize", file: "x.ts", body: body("New one") }]);
  edit(join(ws, "pictures/src/index.ts"), "\n", '\nexport { default as resize } from "./scripts/third";\n');
  writeFileSync(join(ws, "pictures/src/scripts/third.ts"), body("Third"));
  await again.rescan();
  const ids = idsOf(again);
  expect(ids).toMatchObject({ Resize: "photos#resize", Sort: "photos#sort" });
  expect(new Set(Object.values(ids)).size).toBe(4);
  for (const name of ["New one", "Third"]) expect(again.store.listRuns(ids[name], 5)).toEqual([]);
}, 90_000);

test("a copied package gets ids of its own", async () => {
  const { engine, ws } = await start();
  cpSync(join(ws, "photos"), join(ws, "a-copy"), { recursive: true });
  await engine.rescan();
  expect(engine.scripts.map((s) => s.id)).toEqual(["a-copy#resize", "a-copy#sort", "photos#resize", "photos#sort"]);
  expect(engine.script("photos#sort").file).toContain(join("ws", "photos"));
}, 60_000);

test("a script that replaces a deleted one starts fresh", async () => {
  const { engine, ws } = await start();
  await use(engine, "photos#resize");
  await engine.deleteScript("photos#resize");
  edit(join(ws, "photos/src/index.ts"), "\n", '\nexport { default as other } from "./scripts/other";\n');
  writeFileSync(join(ws, "photos/src/scripts/other.ts"), body("Resize"));
  await engine.rescan();
  expect(idsOf(engine)).toEqual({ Resize: "photos#other", Sort: "photos#sort" });
}, 60_000);

test("a deleted script comes back into a package whose folder was renamed since", async () => {
  const { engine, ws } = await start();
  await use(engine, "photos#resize");
  const trash = await engine.deleteScript("photos#resize");
  renameSync(join(ws, "photos"), join(ws, "pictures"));
  await engine.rescan();
  expect(await engine.restoreScript(trash)).toBe("photos#resize");
  expectKept(engine, "photos#resize");
}, 60_000);

test("while a package doesn't load, its scripts aren't forgotten", async () => {
  const { engine, ws } = await start();
  await use(engine, "photos#resize");
  const index = join(ws, "photos/src/index.ts");
  const good = readFileSync(index, "utf8");
  writeFileSync(index, good + "\nexport {{");
  await engine.rescan();
  expect(engine.scripts[0]!.error).toBeTruthy();
  writeFileSync(index, good.replace("default as resize", "default as smaller"));
  await engine.rescan();
  expectKept(engine, "photos#resize");
}, 60_000);

test("the name is found however it is written", () => {
  expect(renamedSources(`defineScript({ name: 'It\\'s on', run() {} })`, "It's on", "Off")[0]).toBe(`defineScript({ name: "Off", run() {} })`);
  expect(renamedSources("defineScript({ run() {} })", "Photos", "Off")).toEqual(['defineScript({\n  name: "Off", run() {} })']);
});
