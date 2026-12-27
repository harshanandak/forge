import { expect, test } from "bun:test";
import { json } from "../../../src/core/state/index.ts";

test("state rejects named array properties even inside records", () => {
  const values = Object.assign([1, 2], { label: "lost" });
  expect(() => json({ values })).toThrow("named properties");
  expect(() => json(Object.defineProperty([], "extra", { value: 1 }))).toThrow(
    "named properties",
  );
  expect(() => json(Object.assign(Array(1), { extra: true }))).toThrow();
  expect(json([1, 2])).toBe("[1,2]");
}, 5000);
