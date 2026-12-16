import { expect, test } from "bun:test";
import { resolveImport } from "./importPath";

const files = new Set(["package.json", "src/index.ts", "src/page.tsx", "src/lib/util.ts", "src/lib/index.ts", "src/data.json"]);

test("relative imports open the file Bun would load", () => {
  expect(resolveImport("src/scripts/run.ts", "../page", files)).toBe("src/page.tsx");
  expect(resolveImport("src/index.ts", "./lib/util.js", files)).toBe("src/lib/util.ts");
  expect(resolveImport("src/index.ts", "./lib", files)).toBe("src/lib/index.ts");
  expect(resolveImport("src/index.ts", "./data.json", files)).toBe("src/data.json");
  expect(resolveImport("src/lib/util.ts", "@/page", files)).toBe("src/page.tsx");
});

test("npm packages, missing files and paths outside the package aren't links", () => {
  expect(resolveImport("src/index.ts", "react", files)).toBeNull();
  expect(resolveImport("src/index.ts", "./nope", files)).toBeNull();
  expect(resolveImport("src/index.ts", "../../elsewhere", files)).toBeNull();
});
