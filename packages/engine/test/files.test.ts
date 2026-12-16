import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listPackageFiles, readPackageFile, writePackageFile } from "../src/files";

test("a package's files skip installs, builds, lockfiles and dotfiles; binaries aren't opened", () => {
  const dir = mkdtempSync(join(tmpdir(), "yenae-files-"));
  for (const d of ["src", "node_modules/x", "dist", ".git"]) mkdirSync(join(dir, d), { recursive: true });
  for (const f of ["package.json", "src/index.ts", "src/page.tsx", "node_modules/x/a.js", "dist/out.js", ".git/HEAD", ".env", "bun.lock"]) writeFileSync(join(dir, f), "x");
  writeFileSync(join(dir, "src/logo.png"), Buffer.from([137, 80, 78, 71, 0, 1]));
  expect(listPackageFiles(dir).map((f) => f.path)).toEqual(["package.json", "src/index.ts", "src/logo.png", "src/page.tsx"]);
  expect(readPackageFile(dir, "src/logo.png").text).toBeNull();
  writePackageFile(dir, "src/page.tsx", "y");
  expect(readPackageFile(dir, "src/page.tsx").text).toBe("y");
  expect(() => writePackageFile(dir, "src/new.ts", "z")).toThrow();
  expect(() => readPackageFile(dir, "../elsewhere")).toThrow();
});
