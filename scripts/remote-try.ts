/**
 * Starts a built remote-access helper against the real Tailscale, up to the page where a
 * person would sign in (nobody does, so nothing joins a network).
 *
 *   bun scripts/remote-try.ts <helper program>
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [program] = process.argv.slice(2);
if (!program) throw new Error("usage: bun scripts/remote-try.ts <helper program>");
const dir = mkdtempSync(join(tmpdir(), "yenae-remote-"));
const helper = Bun.spawn([resolve(program), "--dir", dir, "--to", "127.0.0.1:9", "--name", "yenae-try"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const giveUp = setTimeout(() => helper.kill(), 60_000);
let out = "";
for await (const chunk of helper.stdout.pipeThrough(new TextDecoderStream())) {
  out += chunk;
  if (/"signIn","url":"https:\/\/login\.tailscale\.com\/[^"]+"/.test(out)) break;
}
if (!out.includes("signIn")) throw new Error(`It never asked to sign in: ${out}`);
// It has to leave by itself when the engine goes away.
helper.stdin.end();
const code = await helper.exited;
clearTimeout(giveUp);
if (code !== 0) throw new Error(`It ended with ${code}`);
rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
console.log("It starts, gets a sign-in page from Tailscale, and stops with the engine.");
