import { expect, test } from "bun:test";
import {
  outcome,
  record,
  receipt,
  settle,
  type Claims,
} from "../../../src/blocks/agent-config/write-back.ts";
import { pushTargets } from "../../../src/blocks/agent-config/hook-targets.ts";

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
        structuredContent: {
          ok: true,
          op: "issue." + verb,
          result: { id, generation: 2, lease: { generation: 2 } },
        },
      },
    };
    expect(receipt(event)).toEqual({ id, generation: 2, writeBack: true });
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
  expect(record(claims, { id: "demo-3", generation: 2, writeBack: true })).toBe(
    false,
  );
  expect(record(claims, { id, generation: 2, writeBack: true })).toBe(true);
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
    expect(pushTargets(cmd).length > 0).toBe(true);
  for (const cmd of [
    "git status",
    "git commit -m 'git push'",
    "echo git push",
    "git remote add push url",
  ])
    expect(pushTargets(cmd).length > 0).toBe(false);
}, 5000);

test("global CLI flags preserve operation identity and unknown leading flags fail closed", () => {
  for (const verb of ["claim", "comment"]) {
    const call = (cmd: string) =>
      receipt({
        tool_name: "Bash",
        tool_input: { cmd },
        tool_response: { ...envelope, op: "issue." + verb },
      });
    for (const cmd of [
      "forge --json issue " + verb + " " + id,
      "forge issue --text " + verb + " " + id,
      "forge --input '" + JSON.stringify({ id }) + "' issue " + verb,
      "forge issue " + verb + " --input=-",
    ])
      expect(call(cmd)).toMatchObject(result);
    expect(call("forge --unknown issue " + verb + " " + id)).toBeUndefined();
  }
}, 5000);

test("delayed comments and replayed closes cannot satisfy a newer generation", () => {
  const claims: Claims = new Map();
  record(claims, result);
  for (const verb of ["comment", "close"]) {
    const call = (generation?: number) =>
      receipt({
        tool_name: "issue_" + verb,
        tool_input: { id },
        tool_response: {
          ok: true,
          result: { id, generation, lease: { generation } },
        },
      });
    expect(call()).toBeUndefined();
    expect(record(claims, call(1)!)).toBe(false);
    expect(claims.get(id)?.written).toBe(false);
  }
}, 5000);

test("named --id and --input ids are identified like positional ids", () => {
  const shell = (cmd: string) =>
    receipt({
      tool_name: "exec_command",
      tool_input: { cmd },
      tool_response: {
        stdout: JSON.stringify({
          ok: true,
          op: "issue." + (/ claim /.test(cmd) ? "claim" : "comment"),
          result,
        }),
      },
    });
  const claims: Claims = new Map();
  expect(shell("forge-next issue claim --id " + id)).toEqual(result);
  expect(shell("forge-next issue claim --id=" + id)).toEqual(result);
  expect(
    shell("forge issue claim --input '" + JSON.stringify({ id }) + "'"),
  ).toEqual(result);
  record(claims, shell("forge-next issue claim --id " + id)!);
  expect(record(claims, shell("forge-next issue comment --id " + id)!)).toBe(
    true,
  );
  expect(claims.get(id)?.written).toBe(true);
  expect(
    shell("forge-next issue comment --input '" + JSON.stringify({ id }) + "'"),
  ).toEqual({ id, generation: 2, writeBack: true });
}, 5000);

test("conflicting positional and named ids leave the claim unresolved until a clean write-back", () => {
  const shell = (cmd: string) =>
    receipt({
      tool_name: "exec_command",
      tool_input: { cmd },
      tool_response: {
        stdout: JSON.stringify({
          ok: true,
          op: "issue." + (/ claim /.test(cmd) ? "claim" : "comment"),
          result,
        }),
      },
    });
  const claims: Claims = new Map();
  record(claims, shell("forge-next issue claim " + id + " --id demo-2")!);
  expect(claims.get(id)?.written).toBe(false);
  expect(
    shell("forge-next issue comment " + id + " --id demo-2"),
  ).toBeUndefined();
  expect(
    shell("forge-next issue comment " + id + ' --input \'{"id":"demo-2"}\''),
  ).toBeUndefined();
  expect(record(claims, shell("forge-next issue comment " + id)!)).toBe(true);
  expect(claims.get(id)?.written).toBe(true);
}, 5000);

test("uppercase and historical prefixes resolve to the id the work block returned", () => {
  const mcp = (
    name: string,
    tool_input: Record<string, unknown>,
    body: object,
  ) =>
    receipt({
      tool_name: name,
      tool_input,
      tool_response: { structuredContent: { ok: true, result: body } },
    });
  const claims: Claims = new Map();
  record(claims, mcp("mcp__forge__issue_claim", { id: "DEMO-1" }, result)!);
  expect(claims.get(id)?.generation).toBe(2);
  expect(
    record(
      claims,
      mcp("mcp__forge__issue_comment", { id }, { id, generation: 2 })!,
    ),
  ).toBe(true);
  const legacy: Claims = new Map();
  expect(mcp("mcp__forge__issue_claim", { id: "forge-1" }, result)).toEqual(
    result,
  );
  record(legacy, mcp("mcp__forge__issue_claim", { id: "forge-1" }, result)!);
  expect(
    record(
      legacy,
      mcp("mcp__forge__issue_comment", { id }, { id, generation: 2 })!,
    ),
  ).toBe(true);
}, 5000);

test("an id from another project prefix with the same number does not satisfy a claim", () => {
  const claims: Claims = new Map();
  record(claims, { id, generation: 2 });
  const other = receipt({
    tool_name: "mcp__forge__issue_comment",
    tool_input: { id: "other-1" },
    tool_response: {
      structuredContent: {
        ok: true,
        result: { id: "other-1", generation: 2 },
      },
    },
  })!;
  expect(record(claims, other)).toBe(false);
  expect(claims.get(id)?.written).toBe(false);
}, 5000);

test("cloud MCP results carry the operation result directly in structuredContent", () => {
  const claims: Claims = new Map();
  const claim = receipt({
    tool_name: "mcp__forge__issue_claim",
    tool_input: { id },
    tool_response: {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
      isError: false,
    },
  });
  expect(claim).toEqual(result);
  record(claims, claim!);
  const close = receipt({
    tool_name: "mcp__forge__issue_close",
    tool_input: { id },
    tool_response: {
      content: [{ type: "text", text: "{}" }],
      structuredContent: { id, lease: { generation: 2 } },
      isError: false,
    },
  });
  expect(close).toEqual({ id, generation: 2, writeBack: true });
  expect(record(claims, close!)).toBe(true);
  expect(claims.get(id)?.written).toBe(true);
  expect(
    receipt({
      tool_name: "mcp__forge__issue_comment",
      tool_input: { id },
      tool_response: {
        structuredContent: { id, generation: 2 },
        isError: true,
      },
    }),
  ).toBeUndefined();
}, 5000);

test("operation flags with values do not hide a named or positional write-back id", () => {
  const shell = (cmd: string) =>
    receipt({
      tool_name: "exec_command",
      tool_input: { cmd },
      tool_response: {
        stdout: JSON.stringify({
          ok: true,
          op: "issue." + (/ claim /.test(cmd) ? "claim" : "comment"),
          result,
        }),
      },
    });
  const claims: Claims = new Map();
  record(claims, shell("forge-next issue claim --id " + id)!);
  expect(
    record(
      claims,
      shell("forge-next issue comment --id " + id + " --body 'Done'")!,
    ),
  ).toBe(true);
  expect(claims.get(id)?.written).toBe(true);
  expect(shell("forge-next issue comment " + id + " --body 'Done'")).toEqual({
    id,
    generation: 2,
    writeBack: true,
  });
  expect(shell("forge-next issue comment --body 'Done' " + id)).toEqual({
    id,
    generation: 2,
    writeBack: true,
  });
}, 5000);

const inlineId = (cmd: string) =>
  receipt({
    tool_name: "exec_command",
    tool_input: { cmd },
    tool_response: {
      stdout: JSON.stringify({ ok: true, op: "issue.comment", result }),
    },
  });

test("a double-quoted inline --id names the write-back issue", () => {
  const claims: Claims = new Map();
  record(claims, { id, generation: 2 });
  const event = inlineId("forge issue comment --id=\"demo-1\" --body 'Done'");
  expect(event).toEqual({ id, generation: 2, writeBack: true });
  expect(record(claims, event!)).toBe(true);
  expect(claims.get(id)?.written).toBe(true);
}, 5000);

test("a single-quoted inline --id names the write-back issue", () => {
  const claims: Claims = new Map();
  record(claims, { id, generation: 2 });
  const event = inlineId("forge issue comment --id='demo-1' --body 'Done'");
  expect(event).toEqual({ id, generation: 2, writeBack: true });
  expect(record(claims, event!)).toBe(true);
  expect(claims.get(id)?.written).toBe(true);
}, 5000);

test("a boolean flag before the positional id does not hide it", () => {
  const claims: Claims = new Map();
  record(claims, { id, generation: 2 });
  for (const flag of ["--json", "--text", "--mcp"]) {
    const event = receipt({
      tool_name: "exec_command",
      tool_input: { cmd: `forge issue close ${flag} demo-1 --receipt r` },
      tool_response: {
        stdout: JSON.stringify({
          ok: true,
          op: "issue.close",
          result: { id, lease: { generation: 2 } },
        }),
      },
    });
    expect(event).toEqual({ id, generation: 2, writeBack: true });
    expect(record(claims, event!)).toBe(true);
    claims.get(id)!.written = false;
  }
}, 5000);

test("an unknown flag before the positional id stays fail-closed", () => {
  expect(inlineId("forge issue comment --weird demo-1")).toBeUndefined();
}, 5000);

const reply = (verb: string, target: string, result: object) => ({
  tool_name: "exec_command",
  tool_input: { cmd: "forge-next issue " + verb + " " + target },
  tool_response: {
    stdout: JSON.stringify({ ok: true, op: "issue." + verb, result }),
  },
});

test("an expired or released claim is settled when its lease is no longer live", () => {
  const expired: Claims = new Map();
  settle(expired, outcome(reply("claim", id, result)), undefined);
  expect(expired.get(id)).toEqual({ generation: 2, written: false });
  expect(
    settle(expired, outcome(reply("comment", id, { id })), undefined),
  ).toBe(true);
  expect(expired.get(id)?.written).toBe(true);

  const released: Claims = new Map();
  settle(released, outcome(reply("claim", id, result)), undefined);
  expect(
    settle(released, outcome(reply("release", id, { id })), undefined),
  ).toBe(false);
  expect(released.get(id)?.written).toBe(false);
  expect(
    settle(released, outcome(reply("comment", id, { id })), undefined),
  ).toBe(true);
  expect(released.get(id)?.written).toBe(true);
}, 5000);

test("a delayed write-back cannot settle a reclaimed claim that is still live", () => {
  const claims: Claims = new Map();
  settle(claims, outcome(reply("claim", id, result)), undefined);
  const delayed = outcome(reply("comment", id, { id }));
  settle(claims, outcome(reply("claim", id, { id, generation: 3 })), undefined);
  expect(claims.get(id)).toEqual({ generation: 3, written: false });
  expect(settle(claims, delayed, 3)).toBe(false);
  expect(claims.get(id)).toEqual({ generation: 3, written: false });
  expect([...claims.values()].some((claim) => !claim.written)).toBe(true);
}, 5000);

test("a generationless write-back is ignored while the lease state is unknown", () => {
  const claims: Claims = new Map();
  settle(claims, outcome(reply("claim", id, result)), undefined);
  expect(settle(claims, outcome(reply("comment", id, { id })), null)).toBe(
    false,
  );
  expect(claims.get(id)?.written).toBe(false);
}, 5000);

test("a write-back carrying a newer generation settles the superseded claim", () => {
  const claims: Claims = new Map();
  settle(claims, outcome(reply("claim", id, result)), undefined);
  expect(
    settle(
      claims,
      outcome(reply("comment", id, { id, generation: 3 })),
      undefined,
    ),
  ).toBe(true);
  expect(claims.get(id)?.written).toBe(true);
}, 5000);

test("a live claim still requires its matching write-back", () => {
  const claims: Claims = new Map();
  settle(claims, outcome(reply("claim", id, result)), undefined);
  expect(
    settle(
      claims,
      outcome(reply("comment", id, { id, generation: 1 })),
      undefined,
    ),
  ).toBe(false);
  const failedWrite = {
    ...reply("comment", id, { id }),
    tool_response: {
      exitCode: 1,
      stdout: JSON.stringify({ ok: true, op: "issue.comment", result: { id } }),
    },
  };
  expect(settle(claims, outcome(failedWrite), undefined)).toBe(false);
  expect(claims.get(id)).toEqual({ generation: 2, written: false });
  expect(settle(claims, outcome(reply("comment", id, result)), undefined)).toBe(
    true,
  );
  expect(claims.get(id)?.written).toBe(true);
}, 5000);

test("a write-back on another issue leaves the original claim pending", () => {
  const claims: Claims = new Map();
  settle(claims, outcome(reply("claim", id, result)), undefined);
  expect(
    settle(
      claims,
      outcome(reply("comment", "demo-2", { id: "demo-2" })),
      undefined,
    ),
  ).toBe(false);
  expect(claims.get(id)?.written).toBe(false);
}, 5000);
