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
