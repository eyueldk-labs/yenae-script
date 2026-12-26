/**
 * Builds the remote-access helper (remote/) for every system the app runs on.
 *
 *   bun scripts/remote-helper.ts <out dir>            builds it and records it for the engine
 *   bun scripts/remote-helper.ts <out dir> --check    fails if it isn't the recorded one
 *
 * The app doesn't ship the helper: the engine downloads it when someone turns remote access
 * on, from the GitHub release `remote-<id>`, and runs it only if its SHA-256 is the one in
 * packages/engine/src/remote-helper.json. The build gives the same bytes on every computer
 * (needs the Go version in remote/go.mod), so run this after changing remote/ and commit the JSON.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const [dir, check] = process.argv.slice(2);
if (!dir) throw new Error("usage: bun scripts/remote-helper.ts <out dir> [--check]");
const out = resolve(dir);
const root = join(import.meta.dir, "..");
const record = join(root, "packages/engine/src/remote-helper.json");
mkdirSync(out, { recursive: true });

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const targets = { "win32-x64": ["windows", ".exe"], "linux-x64": ["linux", ""] } as const;

const files: Record<string, { name: string; sha256: string }> = {};
for (const [platform, [os, ext]] of Object.entries(targets)) {
  const file = join(out, `yenae-remote-${os}-x64${ext}`);
  const built = Bun.spawnSync(["go", "build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -buildid=", "-o", file, "."], {
    cwd: join(root, "remote"),
    env: { ...process.env, CGO_ENABLED: "0", GOOS: os, GOARCH: "amd64", GOAMD64: "v1", GOFLAGS: "" },
    stderr: "inherit",
  });
  if (!built.success) process.exit(1);
  const data = readFileSync(file);
  const packed = gzipSync(data, { level: 9 });
  writeFileSync(`${file}.gz`, packed);
  files[platform] = { name: `yenae-remote-${os}-x64${ext}.gz`, sha256: sha256(data) };
  console.log(`${file}.gz (${(packed.length / 1024 / 1024).toFixed(1)} MB)`);
}
const id = sha256(Object.values(files).map((f) => f.sha256).join("\n")).slice(0, 12);

if (check) {
  const recorded = JSON.parse(readFileSync(record, "utf8"));
  if (recorded.id !== id) {
    console.error(`remote/ builds helper ${id}, but the engine expects ${recorded.id}. Run: bun scripts/remote-helper.ts <out dir>, and commit remote-helper.json.`);
    process.exit(1);
  }
} else writeFileSync(record, JSON.stringify({ id, files }, null, 2) + "\n");
console.log(`helper ${id}`);
