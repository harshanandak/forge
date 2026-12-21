import { expect, spyOn, test } from "bun:test";
import {
  mcpToolName,
  operationFromMcpToolName,
  parseOperationName,
} from "../../src/contract/naming.ts";
import { parseVersion } from "../../src/contract/version.ts";
import * as validators from "../../src/generated/validators.ts";

test("a repeated operation name is parsed once and shared frozen", () => {
  const first = parseOperationName("issue.show");
  expect(first).toEqual({ noun: "issue", verb: "show" });
  expect(parseOperationName("issue.show")).toBe(first);
  expect(Object.isFrozen(first)).toBe(true);
  expect(parseOperationName("Not An Op")).toBeUndefined();
  expect(parseOperationName("Not An Op")).toBeUndefined();
}, 5_000);

test("a repeated MCP name conversion is validated once per spelling", () => {
  let validations = 0;
  const validate = validators.validateMcpToolName;
  const spy = spyOn(validators, "validateMcpToolName").mockImplementation(
    (...args) => {
      validations += 1;
      return validate(...args);
    },
  );
  try {
    expect(mcpToolName("memoize.probe")).toBe("memoize_probe");
    expect(validations).toBe(1);
    for (let index = 0; index < 20; index += 1)
      expect(mcpToolName("memoize.probe")).toBe("memoize_probe");
    expect(validations).toBe(1);
    expect(mcpToolName("memoize.probe", "agent")).toBe("agent_memoize_probe");
    expect(mcpToolName("memoize.probe", "agent")).toBe("agent_memoize_probe");
    expect(validations).toBe(2);
    expect(mcpToolName("Not An Op")).toBeUndefined();
    expect(mcpToolName("Not An Op")).toBeUndefined();
    expect(validations).toBe(2);
    expect(operationFromMcpToolName("memoize_probe")).toBe("memoize.probe");
    expect(operationFromMcpToolName("memoize_probe")).toBe("memoize.probe");
    expect(validations).toBe(3);
    expect(operationFromMcpToolName("Memoize_Probe")).toBeUndefined();
    expect(operationFromMcpToolName("Memoize_Probe")).toBeUndefined();
    expect(validations).toBe(4);
  } finally {
    spy.mockRestore();
  }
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
