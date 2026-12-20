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

for (const command of ["printf x | dd of=target.txt", "cp a x", "mv a x"]) {
  test(
    command + " denies an unstamped working directory",
    () => {
      expect(
        orientationDecision(
          { tool_name: "Bash", tool_input: { command } },
          "/repo",
          () => false,
        ),
      ).toEqual({
        decision: "deny",
        message:
          "Run forge --hook hook.session-start with this session's JSON in the destination project, then retry.",
      });
    },
    15_000,
  );
}

test("cp a x allows an oriented working directory", () => {
  expect(
    orientationDecision(
      { tool_name: "Bash", tool_input: { command: "cp a x" } },
      "/repo",
      (path) => path === "/repo",
    ),
  ).toEqual({ decision: "allow", message: "" });
}, 15_000);

test("write-capable commands use the tool working directory override", () => {
  expect(
    orientationDecision(
      {
        tool_name: "Bash",
        tool_input: { command: "cp a x", cwd: "/repo" },
        cwd: "/unoriented",
      },
      "/fallback",
      (path) => path === "/repo",
    ),
  ).toEqual({ decision: "allow", message: "" });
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
