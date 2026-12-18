import { expect, setDefaultTimeout, test } from "bun:test";
import {
  patchToolList,
  readToolList,
  type ToolListState,
} from "../../../src/blocks/agent-config/hygiene.ts";

setDefaultTimeout(15_000);

const toolState = (value: unknown, tool = "codemode"): ToolListState => {
  const read = readToolList(value, tool);
  if (read.kind === "invalid") throw new Error("invalid tool list");
  return read.state;
};

test("Pi tool state applies the plain selection before ordered modifiers", () => {
  const initial = toolState(["-codemode", "codemode"]);
  expect(initial.enabled).toBe(false);
  const enabled = patchToolList(initial, "codemode", true);
  expect(enabled).toEqual(["-codemode", "codemode", "+codemode"]);
  expect(toolState(enabled).enabled).toBe(true);
});

test("Pi enable preserves an explicit empty replacement selection", () => {
  expect(patchToolList(toolState(undefined), "codemode", true)).toEqual([
    "+codemode",
  ]);
  expect(patchToolList(toolState([]), "codemode", true)).toEqual(["codemode"]);
  const both = patchToolList(
    toolState(["codemode"], "tool_search"),
    "tool_search",
    true,
  );
  expect(both).toEqual(["codemode", "+tool_search"]);
});

test("Pi disable preserves the replacement baseline and is idempotent", () => {
  const initial = toolState(["codemode", "+tool_search"]);
  const disabled = patchToolList(initial, "codemode", false);
  expect(disabled).toEqual(["codemode", "+tool_search", "-codemode"]);
  const reread = toolState(disabled);
  expect(reread.enabled).toBe(false);
  expect(patchToolList(reread, "codemode", false)).toEqual(disabled);
});
