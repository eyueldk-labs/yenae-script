import { expect, test } from "bun:test";
import { z } from "zod";
import { defineScript, coerceParams } from "../src/index";

const script = defineScript({
  name: "Clean photos",
  params: z.object({
    folder: z.string().meta({ kind: "folder", title: "Photos" }).default("/tmp"),
    days: z.number().int().min(1).max(90).default(30).describe("Older than (days)"),
    key: z.string().meta({ kind: "secret", title: "API key" }),
    format: z.enum(["jpg", "webp"]).default("webp"),
    dry: z.boolean().default(false),
    note: z.string().optional(),
  }),
  run: ({ params: { folder, days, key, format, dry, note } }) => `${folder} ${days} ${key.length} ${format} ${dry} ${note ?? "-"}`,
});

test("a Zod schema becomes the app's form fields", () => {
  expect(script.meta.params).toEqual({
    folder: { kind: "folder", label: "Photos", default: "/tmp", optional: false },
    days: { kind: "number", min: 1, max: 90, description: "Older than (days)", default: 30, optional: false },
    key: { kind: "text", secret: true, label: "API key", optional: false },
    format: { kind: "select", options: [{ value: "jpg", label: "jpg" }, { value: "webp", label: "webp" }], default: "webp", optional: false },
    dry: { kind: "boolean", default: false, optional: false },
    note: { kind: "text", optional: true },
  });
});

test("values go through the schema: defaults filled, bad ones explained", async () => {
  const values = coerceParams(script.meta.params, { key: "abc", days: "7" });
  expect(await script.run(values)).toBe("/tmp 7 3 webp false -");
  expect(() => script.run(coerceParams(script.meta.params, { key: "abc", days: "0" }))).toThrow("days: Too small: expected number to be >=1");
});

test("reading a value straight off run's argument (the old run({ name })) says how to update", async () => {
  const old = defineScript({ name: "Old", params: { name: { default: "x" } }, run: (c: any) => c.name });
  expect(() => old.run({ name: "x" })).toThrow(/old Yenae Script API.*run\(\{ params \}\)/s);
  const ok = defineScript({ name: "New", params: { name: { default: "x" } }, run: ({ params }) => params.name });
  expect(await ok.run({ name: "y" })).toBe("y");
});
