import { expect, test } from "bun:test";
import { orientationDecision } from "../../../src/blocks/agent-config/orientation.ts";

test("read tools do not need a stamp and ambiguous writes cannot use one", () => {
  for (const tool_name of ["Read", "Grep"]) {
    expect(
      orientationDecision({ tool_name }, "/repo", () => false),
    ).toMatchObject({ decision: "allow" });
  }
  expect(
    orientationDecision(
      {
        toolCall: {
          name: "run_command",
          args: { CommandLine: 'echo x > "$target"' },
        },
      },
      "/repo",
      () => true,
    ),
  ).toMatchObject({ decision: "deny" });
}, 15_000);

test("all destinations require orientation, including writes chained to a recovery command", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: { command: "forge issue ready && echo x > ../other/file" },
      },
      "/repo",
      (path) => path.startsWith("/repo/"),
    ),
  ).toMatchObject({ decision: "deny" });
}, 15_000);

test("printf x | dd of=target.txt denies an unstamped working directory", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: { command: "printf x | dd of=target.txt" },
      },
      "/repo",
      () => false,
    ),
  ).toEqual({
    decision: "deny",
    message:
      "Run forge --hook hook.session-start with this session's JSON in the destination project, then retry.",
  });
}, 15_000);

for (const command of ["cp a x", "mv a x"]) {
  test(
    command + " keeps its unresolvable destination closed",
    () => {
      expect(
        orientationDecision(
          { tool_name: "Bash", tool_input: { command } },
          "/repo",
          () => false,
        ),
      ).toEqual({
        decision: "deny",
        message: "Cannot resolve write destination. Use an explicit file path.",
      });
    },
    15_000,
  );
}

test("an oriented working directory does not excuse an unoriented write target", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: { command: "echo x | tee /other/file" },
      },
      "/repo",
      (path) => path === "/repo",
    ),
  ).toEqual({
    decision: "deny",
    message:
      "Run forge --hook hook.session-start with this session's JSON in the destination project, then retry.",
  });
}, 15_000);

test("write-capable commands use the tool working directory override", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: { command: "git commit -m x", cwd: "/repo" },
        cwd: "/unoriented",
      },
      "/fallback",
      (path) => path === "/repo",
    ),
  ).toEqual({ decision: "allow", message: "" });
}, 15_000);

for (const command of [
  "forge --hook hook.session-start",
  "forge-next --hook hook.session-start",
]) {
  test(
    command + " is allowed without orientation",
    () => {
      expect(
        orientationDecision(
          { tool_name: "Bash", tool_input: { command } },
          "/repo",
          () => false,
        ),
      ).toEqual({ decision: "allow", message: "" });
    },
    15_000,
  );
}

test("forge --hook hook.session-start < session.json is allowed without orientation", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: {
          command: "forge --hook hook.session-start < session.json",
        },
      },
      "/repo",
      () => false,
    ),
  ).toEqual({ decision: "allow", message: "" });
}, 15_000);

test("printf output piped to the recovery hook is denied without orientation", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: {
          command:
            "printf '%s' '{\"session_id\":\"s\"}' | forge --hook hook.session-start",
        },
      },
      "/repo",
      () => false,
    ),
  ).toEqual({
    decision: "deny",
    message:
      "Run forge --hook hook.session-start with this session's JSON in the destination project, then retry.",
  });
}, 15_000);

for (const command of [
  "forge --hook hook.session-start <<< '{}'",
  "forge --hook hook.session-start <<EOF\n{}\nEOF",
]) {
  test(
    command.split("\n")[0] + " is denied without orientation",
    () => {
      expect(
        orientationDecision(
          { tool_name: "Bash", tool_input: { command } },
          "/repo",
          () => false,
        ),
      ).toMatchObject({ decision: "deny" });
    },
    15_000,
  );
}

test("a commented heredoc is denied without orientation", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: {
          command:
            "forge --hook hook.session-start # <<EOF\necho x > /other/file\nEOF",
        },
      },
      "/repo",
      () => false,
    ),
  ).toMatchObject({ decision: "deny" });
}, 15_000);

test("a multi-line command beginning with recovery is denied without orientation", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: { command: "forge --hook hook.session-start\necho x" },
      },
      "/repo",
      () => false,
    ),
  ).toMatchObject({ decision: "deny" });
}, 15_000);

test("cp a b | forge --hook hook.session-start stays denied", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: { command: "cp a b | forge --hook hook.session-start" },
      },
      "/repo",
      () => false,
    ),
  ).toMatchObject({ decision: "deny" });
}, 15_000);

test("sed write output piped to the recovery hook stays denied", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: {
          command:
            "sed -n '$w /other/file' session.json | forge --hook hook.session-start",
        },
      },
      "/repo",
      () => false,
    ),
  ).toMatchObject({ decision: "deny" });
}, 15_000);

test("forge --hook hook.session-start && cp a b stays denied", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: { command: "forge --hook hook.session-start && cp a b" },
      },
      "/repo",
      () => false,
    ),
  ).toMatchObject({ decision: "deny" });
}, 15_000);

test("a chained read does not inherit the recovery exemption", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: { command: "forge --hook hook.session-start && cat f" },
      },
      "/repo",
      () => false,
    ),
  ).toEqual({
    decision: "deny",
    message:
      "Run forge --hook hook.session-start with this session's JSON in the destination project, then retry.",
  });
}, 15_000);

test("a redirected recovery command does not inherit the exemption", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: {
          command: "forge --hook hook.session-start > /stamped/out",
        },
      },
      "/repo",
      (path) => path === "/stamped/out",
    ),
  ).toEqual({
    decision: "deny",
    message:
      "Run forge --hook hook.session-start with this session's JSON in the destination project, then retry.",
  });
}, 15_000);

for (const command of ["cat f", "grep x f", "rg x", "sed -n 1p f", "echo hi"]) {
  test(
    command + " stays allowed without orientation",
    () => {
      expect(
        orientationDecision(
          { tool_name: "Bash", tool_input: { command } },
          "/repo",
          () => false,
        ),
      ).toEqual({ decision: "allow", message: "" });
    },
    15_000,
  );
}
