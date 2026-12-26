/**
 * Remote access: opening the app from the person's phone or another computer.
 *
 * A helper program (remote/, written in Go) puts this computer on the person's own Tailscale
 * network, with no separate Tailscale install, and passes what comes in from there to a gate
 * (gate.ts) on 127.0.0.1. Nothing is open to the internet. The network is the first lock;
 * the second is ours: a device gets in only with a key it received through a one-time invite
 * (the QR code) made here.
 *
 * The helper is downloaded when remote access is first turned on (see scripts/remote-helper.ts).
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Engine } from "./engine";
import { serveGate, type Gate } from "./gate";
import { newDeviceId } from "./ids";
import { openPage } from "./launch";
import { eachLine } from "./lines";
import helper from "./remote-helper.json";

export type RemoteStatus =
  | { step: "off" }
  /** Downloading the helper, the first time. */
  | { step: "getting" }
  | { step: "starting" }
  /** The person has something to do on a Tailscale page: sign in, have the computer approved, or allow https. */
  | { step: "signIn" | "approve" | "https"; url: string }
  | { step: "on"; address: string }
  | { step: "error"; message: string };

export interface RemoteDevice {
  id: string;
  name: string;
  addedAt: number;
  seenAt: number;
}

const INVITE_MS = 10 * 60_000;
/** The helper is about 23 MB unpacked; a download that unpacks to more isn't it. */
const MAX_HELPER = 100 * 1024 * 1024;
const TAILSCALE = "https://login.tailscale.com/";

const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

const unpack = (packed: ArrayBuffer) => {
  try {
    return gunzipSync(packed, { maxOutputLength: MAX_HELPER });
  } catch {
    return null;
  }
};

export class Remote {
  private status: RemoteStatus = { step: "off" };
  private gate: Gate | null = null;
  private proc: Bun.Subprocess<"pipe", "pipe", "ignore"> | null = null;
  /** Goes up at every start and stop, so work begun before one doesn't carry on after it. */
  private round = 0;
  private failures = 0;
  /** The helper before this one still leaving: two at once would claim the same place in the network. */
  private leaving: Promise<unknown> = Promise.resolve();
  private invited: { hash: string; until: number } | null = null;
  /** The person just turned it on: Tailscale's pages open by themselves until it works. */
  private guiding = false;
  private opened = "";

  constructor(
    private engine: Engine,
    private dir: string,
  ) {}

  private get wanted() {
    return this.engine.store.getValue<boolean>("remote") === true;
  }

  info(): { on: boolean; status: RemoteStatus; devices: RemoteDevice[] } {
    return {
      on: this.wanted,
      status: this.status,
      devices: this.engine.store.devices().map(({ id, name, addedAt, seenAt }) => ({ id, name, addedAt, seenAt })),
    };
  }

  /** The person's switch. */
  set(on: boolean) {
    if (on === this.wanted) return;
    this.engine.store.setValue("remote", on);
    this.guiding = on;
    this.opened = "";
    if (on) this.start();
    else this.stop();
  }

  /** Starts it if it is switched on. */
  start() {
    if (!this.wanted || this.status.step !== "off") return;
    this.failures = 0;
    void this.launch(++this.round);
  }

  stop(): Promise<unknown> {
    this.round++;
    this.status = { step: "off" };
    this.invited = null;
    this.gate?.stop();
    this.gate = null;
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      // The helper stops when its input closes.
      proc.stdin.end();
      const late = setTimeout(() => proc.kill(), 2000);
      this.leaving = proc.exited.then(() => clearTimeout(late));
    }
    return this.leaving;
  }

  /** Leaves the Tailscale network for good, and forgets every device. */
  async signOut() {
    if (this.proc) {
      const proc = this.proc;
      proc.stdin.write("logout\n");
      proc.stdin.flush();
      await Promise.race([proc.exited, Bun.sleep(16_000)]);
    }
    this.engine.store.setValue("remote", false);
    await this.stop();
    for (const d of this.engine.store.devices()) this.engine.store.removeDevice(d.id);
    rmSync(join(this.dir, "network"), { recursive: true, force: true, maxRetries: 5 });
  }

  /** Opens the Tailscale page the person has to visit next. */
  openPage() {
    if ("url" in this.status) openPage(this.status.url);
  }

  private async launch(round: number) {
    const current = () => round === this.round;
    try {
      const [cmd] = await Promise.all([this.helper(current), this.leaving]);
      if (!current()) return;
      this.status = { step: "starting" };
      const key = randomBytes(32).toString("base64url");
      this.gate ??= serveGate(this.engine, this);
      this.gate.key = key;
      const network = join(this.dir, "network");
      mkdirSync(network, { recursive: true, mode: 0o700 });
      // Certificates are listed publicly with their address, so the computer's own name stays out of it.
      const proc = Bun.spawn([...cmd, "--dir", network, "--to", `127.0.0.1:${this.gate.port}`, "--name", "yenae"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        env: { ...process.env, YENAE_REMOTE_KEY: key },
        windowsHide: true,
      });
      this.proc = proc;
      const read = eachLine((line) => {
        if (current()) this.heard(JSON.parse(line));
      });
      for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) read(chunk);
      await proc.exited;
      throw new Error("Remote access stopped. Starting it again…");
    } catch (e: any) {
      if (!current()) return;
      this.proc?.kill();
      this.proc = null;
      this.status = { step: "error", message: e?.message ?? String(e) };
      setTimeout(() => current() && this.launch(round), Math.min(300_000, 5000 * 2 ** this.failures++));
    }
  }

  /** A line from the helper (see `status` in remote/main.go). */
  private heard(m: { state: string; url?: string; address?: string; message?: string }) {
    switch (m.state) {
      case "signIn":
      case "approve":
      case "https": {
        const url = String(m.url);
        this.status = { step: m.state, url };
        if (this.guiding && url !== this.opened && url.startsWith(TAILSCALE)) {
          this.opened = url;
          openPage(url);
        }
        return;
      }
      case "on":
        this.status = { step: "on", address: String(m.address) };
        this.failures = 0;
        this.guiding = false;
        return;
      case "error":
        this.status = { step: "error", message: String(m.message) };
        return;
      case "starting":
        this.status = { step: "starting" };
    }
  }

  /** The helper's command, after downloading it if this version of it isn't here yet. */
  private async helper(current: () => boolean): Promise<string[]> {
    // For trying a helper just built, and for tests.
    if (process.env.YENAE_REMOTE_HELPER) return JSON.parse(process.env.YENAE_REMOTE_HELPER);
    const file = (helper.files as Record<string, { name: string; sha256: string } | undefined>)[`${process.platform}-${process.arch}`];
    if (!file) throw new Error("Remote access isn't available for this kind of computer yet.");
    const exe = `yenae-remote-${helper.id}${process.platform === "win32" ? ".exe" : ""}`;
    const path = join(this.dir, exe);
    const intact = (data: Uint8Array) => createHash("sha256").update(data).digest("hex") === file.sha256;
    if (existsSync(path) && intact(await Bun.file(path).bytes())) return [path];

    this.status = { step: "getting" };
    const res = await fetch(`https://github.com/eyueldk-labs/yenae-script/releases/download/remote-${helper.id}/${file.name}`, { signal: AbortSignal.timeout(15 * 60_000) }).catch(() => null);
    const packed = res?.ok ? await res.arrayBuffer().catch(() => null) : null;
    if (!packed) throw new Error("Couldn't download what remote access needs. Are you online? Trying again soon.");
    const data = unpack(packed);
    if (!data || !intact(data)) throw new Error("The download was damaged. Trying again soon.");
    if (!current()) return [path];
    mkdirSync(this.dir, { recursive: true });
    for (const f of readdirSync(this.dir)) if (f.startsWith("yenae-remote-")) rmSync(join(this.dir, f), { force: true });
    writeFileSync(`${path}.new`, data);
    chmodSync(`${path}.new`, 0o755);
    renameSync(`${path}.new`, path);
    return [path];
  }

  // ---- devices ----

  get address() {
    return this.status.step === "on" ? this.status.address : null;
  }

  /**
   * An address that adds the device opening it: once, within ten minutes. The code is after
   * the #, which browsers keep to themselves.
   */
  invite(): { url: string; until: number } {
    if (!this.address) throw new Error("Remote access isn't on yet.");
    const code = randomBytes(24).toString("base64url");
    this.invited = { hash: hash(code), until: Date.now() + INVITE_MS };
    return { url: `${this.address}/#add=${code}`, until: this.invited.until };
  }

  cancelInvite() {
    this.invited = null;
  }

  /** Uses up the invite; returns the new device's key, or null if the code isn't good (any more). */
  accept(code: string, name: string): { id: string; key: string } | null {
    if (!this.invited || Date.now() > this.invited.until || hash(code) !== this.invited.hash) return null;
    this.invited = null;
    const id = newDeviceId();
    const key = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.engine.store.addDevice({ id, name, keyHash: hash(key), addedAt: now, seenAt: now });
    return { id, key };
  }

  /** The device this key belongs to. */
  deviceOf(key: string): RemoteDevice | null {
    const keyHash = hash(key);
    const device = this.engine.store.devices().find((d) => d.keyHash === keyHash);
    if (!device) return null;
    if (Date.now() - device.seenAt > 60_000) this.engine.store.sawDevice(device.id, Date.now());
    return device;
  }

  remove(id: string) {
    // It may have seen the invite that is still open.
    this.cancelInvite();
    this.engine.store.removeDevice(id);
    this.gate?.disconnect(id);
  }
}
