/**
 * Checks that a release works the way installed apps and new people will get it:
 *
 *   bun scripts/live-check.ts <version> [folder]
 *
 * With a folder it checks a draft's files, downloaded there; without one, what is live at
 * the addresses apps and the download page use. The downloads must carry this version and
 * a signature installed apps accept, and the small update's engine must start and run a script.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync, unzipSync } from "fflate";
import helper from "../packages/engine/src/remote-helper.json";
import { shellId } from "./shell-id";

const [version, folder] = process.argv.slice(2);
if (!version) throw new Error("usage: bun scripts/live-check.ts <version> [folder]");

const releases = "https://github.com/eyueldk-labs/yenae-script/releases";
const root = join(import.meta.dir, "..");

/** Tries again for a minute: GitHub can take a moment to serve a new release. A draft's files are already here. */
async function patiently<T>(what: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await what();
    } catch (error) {
      if (folder || tries === 12) throw error;
      await Bun.sleep(5000);
    }
  }
}

/** One of the release's files: from the draft's folder, by the end of its name, or from its address. */
async function get(name: string, url: string): Promise<Uint8Array> {
  if (folder) {
    const file = readdirSync(folder).find((f) => f.endsWith(name));
    if (!file) throw new Error(`The draft has no ${name}`);
    return readFileSync(join(folder, file));
  }
  // The installers' addresses are GitHub's API, which sends the file itself only when asked like this (Tauri does too).
  const res = await fetch(url, { headers: { accept: "application/octet-stream" }, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

interface Feed {
  version: string;
  platforms: Record<string, { url: string; signature: string }>;
}

/** An update feed, once it is this version's. */
const feed = (name: string) =>
  patiently(async () => {
    const got = JSON.parse(new TextDecoder().decode(await get(name, `${releases}/latest/download/${name}`))) as Feed;
    if (got.version !== version) throw new Error(`${name} is for ${got.version}, not ${version}`);
    return got;
  });

/** Checks a file's signature against the key built into installed apps (minisign, as Tauri's updater does). */
const conf = JSON.parse(readFileSync(join(root, "apps/desktop/src-tauri/tauri.conf.json"), "utf8"));
const line = (file: string, n: number) => Buffer.from(Buffer.from(file, "base64").toString().split("\n")[n]!, "base64");
const appKey = line(conf.plugins.updater.pubkey, 1);
const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), appKey.subarray(10)]), format: "der", type: "spki" });
function signed(data: Uint8Array, signature: string) {
  const sig = line(signature, 1);
  return sig.subarray(2, 10).equals(appKey.subarray(2, 10)) && verify(null, createHash("blake2b512").update(data).digest(), publicKey, sig.subarray(10));
}

async function download(what: string, name: string, { url, signature }: { url: string; signature: string }) {
  const data = await patiently(() => get(name, url));
  if (!signed(data, signature)) throw new Error(`${what}: installed apps would refuse its signature`);
  console.log(`✓ ${what} is signed (${(data.length / 1024 / 1024).toFixed(1)} MB)`);
  return data;
}

/** Starts the small update's engine in empty folders and runs an example script with it. */
async function tryEngine(zip: Uint8Array) {
  const work = mkdtempSync(join(tmpdir(), "yenae-live-"));
  for (const [name, data] of Object.entries(unzipSync(zip))) {
    const file = join(work, "app", name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }
  if (!existsSync(join(work, "app/ui/index.html"))) throw new Error("The small update has no interface in it");
  const { icons } = JSON.parse(readFileSync(join(work, "app/ui/manifest.json"), "utf8")) as { icons: { src: string }[] };
  for (const f of ["/sw.js", ...icons.map((i) => i.src)]) if (!existsSync(join(work, "app/ui", f))) throw new Error(`The interface can't be installed on another device: ${f} is missing`);
  const engine = Bun.spawn([process.execPath, join(work, "app/engine/main.js"), "--data", join(work, "data"), "--workspace", join(work, "scripts"), "--port", "47399"], {
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    const giveUp = setTimeout(() => engine.kill(), 90_000);
    let out = "";
    for await (const chunk of engine.stdout) {
      out += new TextDecoder().decode(chunk);
      if (/YENAE_READY .*\n/.test(out)) break;
    }
    const ready = /YENAE_READY (.*)\n/.exec(out);
    if (!ready) throw new Error(`The engine didn't start: ${out}`);
    const { port, token } = JSON.parse(ready[1]!) as { port: number; token: string };
    const api = async (path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
        method: body ? "POST" : "GET",
        headers: { authorization: `Bearer ${token}` },
        body: body ? JSON.stringify(body) : undefined,
      });
      const got = await res.json();
      if (!res.ok) throw new Error(`${path}: ${got.error}`);
      return got;
    };
    const { scripts } = (await api("state")) as { scripts: { id: string; error: string | null }[] };
    const broken = scripts.find((s) => s.error);
    if (broken) throw new Error(`${broken.id}: ${broken.error}`);
    // The first example: it prints, asks a question and shows the answer.
    const { id } = await api("run", { script: "examples#sayHello", params: { name: "friend", times: 1 } });
    for (;;) {
      const run = await api(`run/get?id=${id}`);
      if (run.status === "ok") break;
      if (run.status === "waiting") await api("run/answer", { run: id, id: run.pendingAsk.id, value: "Red" });
      else if (run.status !== "running") throw new Error(`The example script ${run.status}: ${run.error}`);
      await Bun.sleep(200);
    }
    clearTimeout(giveUp);
    console.log(`✓ the engine starts and runs a script`);
  } finally {
    engine.kill();
    await engine.exited;
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** What the engine downloads when remote access is turned on (it has its own release, live before the app's). */
async function checkHelper(name: string, sha256: string) {
  const res = await patiently(async () => {
    const got = await fetch(`${releases}/download/remote-${helper.id}/${name}`, { signal: AbortSignal.timeout(120_000) });
    if (!got.ok) throw new Error(`${name} answered ${got.status}`);
    return got;
  });
  if (createHash("sha256").update(gunzipSync(new Uint8Array(await res.arrayBuffer()))).digest("hex") !== sha256) throw new Error(`${name} isn't the one the engine expects`);
  console.log(`✓ ${name} is the one the engine expects`);
}

const [small, full] = await Promise.all([feed("bundle.json"), feed("latest.json")]);
const bundle = small.platforms[`bundle-${shellId()}`];
if (!bundle) throw new Error("bundle.json has no small update for this shell");
const installers = { "windows-x86_64": "_x64-setup.exe", "linux-x86_64": "_amd64.AppImage", "linux-x86_64-deb": "_amd64.deb" };
const [zip] = await Promise.all([
  download("the small update", `yenae-bundle-${version}.zip`, bundle),
  ...Object.values(helper.files).map((f) => checkHelper(f.name, f.sha256)),
  ...Object.entries(installers).map(([os, end]) => {
    const installer = full.platforms[os];
    if (!installer) throw new Error(`latest.json has no installer for ${os}`);
    return download(`the installer for ${os}`, `_${version}${end}`, installer);
  }),
]);
await tryEngine(zip!);
console.log(`${version} works`);
