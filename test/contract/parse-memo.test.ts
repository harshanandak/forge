import { expect, test } from "bun:test";
import { parseOperationName } from "../../src/contract/naming.ts";
import { parseVersion } from "../../src/contract/version.ts";

test("a repeated operation name is parsed once and shared frozen", () => {
  const first = parseOperationName("issue.show");
  expect(first).toEqual({ noun: "issue", verb: "show" });
  expect(parseOperationName("issue.show")).toBe(first);
  expect(Object.isFrozen(first)).toBe(true);
  expect(parseOperationName("Not An Op")).toBeUndefined();
  expect(parseOperationName("Not An Op")).toBeUndefined();
}, 5_000);

test("a repeated version is parsed once and shared frozen", () => {
  const first = parseVersion("1.2.3-rc.1");
  expect(first).toEqual({
    major: 1,
    minor: 2,
    patch: 3,
    prerelease: ["rc", 1],
  });
  expect(parseVersion("1.2.3-rc.1")).toBe(first);
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(first?.prerelease)).toBe(true);
  expect(parseVersion("one.two")).toBeUndefined();
}, 5_000);
