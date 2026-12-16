import { expect, test } from "bun:test";
import { onlyFields, startValues } from "./Form";

const params = { name: { kind: "text" as const, default: "Ann" } } as any;

test("the form drops a value for a field the script no longer has", () => {
  expect(onlyFields(params, { name: "Bo", message: "Hello" })).toEqual({ name: "Bo" });
});

test("starting values from the last run keep only the current fields", () => {
  const { values } = startValues({ id: "s", params }, { params: { name: "Cy", message: "Hello" }, startedAt: Date.now() });
  expect(values).toEqual({ name: "Cy" });
});
