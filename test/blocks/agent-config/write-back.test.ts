import { expect, test } from "bun:test";
import {
  record,
  receipt,
  type Claims,
} from "../../../src/blocks/agent-config/write-back.ts";
import { pushes } from "../../../src/blocks/agent-config/hook-targets.ts";

const id = "demo-1";
const result = { id, generation: 2 };
const envelope = { ok: true, op: "issue.claim", result };
const claim = {
  tool_name: "mcp__forge__issue_claim",
  tool_input: { id },
  tool_response: { structuredContent: envelope },
};

test("only successful matching MCP receipts update the current generation", () => {
  const claims: Claims = new Map();
  expect(receipt(claim)).toEqual(result);
  record(claims, receipt(claim)!);
  record(claims, { id: "demo-2", generation: 1 });
  for (const verb of ["comment", "close"]) {
    const event = {
      tool_name: "issue_" + verb,
      tool_input: { id },
      tool_response: {
        structuredContent: { ok: true, op: "issue." + verb, result: { id } },
      },
    };
    expect(receipt(event)).toEqual({ id });
    expect(
      receipt({ ...event, tool_input: { id, dryRun: true } }),
    ).toBeUndefined();
    expect(receipt({ ...event, tool_input: { id: "demo-2" } })).toBeUndefined();
    expect(
      receipt({
        ...event,
        tool_response: { ...event.tool_response, isError: true },
      }),
    ).toBeUndefined();
  }
  expect(record(claims, { id: "demo-3" })).toBe(false);
  expect(record(claims, { id })).toBe(true);
  expect(record(claims, result)).toBe(false);
  expect(record(claims, { id, generation: 1 })).toBe(false);
  expect(claims.get(id)?.written).toBe(true);
  expect(claims.get("demo-2")?.written).toBe(false);
  expect(record(claims, { id, generation: 3 })).toBe(true);
  expect(claims.get(id)?.written).toBe(false);
}, 5000);

test("shell claims require generation and positive success without conflicting failure evidence", () => {
  const call = (cmd: string, tool_response: object) =>
    receipt({ tool_name: "exec_command", tool_input: { cmd }, tool_response });
  const command = "forge-next issue claim " + id;
  const success = { stdout: JSON.stringify(envelope) };
  expect(call(command, success)).toEqual(result);
  for (const response of [
    {},
    { exitCode: 0 },
    { ...success, exitCode: 1 },
    { ...success, interrupted: true },
    { ...envelope, ok: false },
    { ...envelope, result: { id } },
  ])
    expect(call(command, response)).toBeUndefined();
  for (const cmd of [
    command + " --dry-run",
    command + "; true",
    "echo " + command,
    command + "0",
  ])
    expect(call(cmd, success)).toBeUndefined();
}, 5000);

test("push classification follows shell command boundaries and git global options", () => {
  for (const cmd of [
    "git push",
    "git -C repo push origin HEAD",
    "git status && env git -c x=y push",
    "sudo git push",
  ])
    expect(pushes(cmd)).toBe(true);
  for (const cmd of [
    "git status",
    "git commit -m 'git push'",
    "echo git push",
    "git remote add push url",
  ])
    expect(pushes(cmd)).toBe(false);
}, 5000);
