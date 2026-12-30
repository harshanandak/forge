import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { powerShellArgs } from "../../powershell.ts";
import { listedBlocks } from "../../../src/assembly/agent-config/listed-blocks.ts";
import { validateWithSchema } from "../../../src/contract/schema.ts";
import schema from "../../../src/blocks/agent-config/schemas/check-output.json" with { type: "json" };

const digest = "sha256:" + "a".repeat(64);
const report = (effects: string[], deviceOnly = false) =>
  listedBlocks(
    [
      {
        id: "example.org/router",
        package: "@example/router",
        version: "1.0.0",
        digest,
        effects,
      },
    ],
    () =>
      Promise.resolve(() => ({
        admitted: true,
        effects: ["files:read"],
        routingRequired: !deviceOnly,
        deviceOnly,
      })),
  );

test("routing approval is required even when the list omits files:read", async () => {
  expect((await report([])).states).toMatchObject([
    { state: "grants_required", missingEffects: ["files:read"] },
  ]);
}, 5000);

test("the check schema accepts a listed routing repair", async () => {
  expect(
    validateWithSchema(
      schema.properties.blocks,
      (await report(["files:read"])).states,
    ),
  ).toEqual([]);
}, 5000);

for (const shell of ["bash", "powershell", "pwsh"]) {
  test.skipIf(process.platform !== "win32" && shell !== "bash")(
    `routing grant reaches native argv in ${shell}`,
    async () => {
      const { states } = await report(["files:read"]);
      const [{ next }] = states as [{ next: string[] }];
      const command = next
        .find((line) =>
          line.startsWith(
            shell === "powershell" ? "Windows PowerShell 5.1" : "Bash",
          ),
        )!
        .replace(
          /^.*?npx forge /,
          "node -p 'JSON.stringify(process.argv.slice(1))' -- ",
        );
      const bash =
        process.platform === "win32"
          ? "C:/Program Files/Git/bin/bash.exe"
          : "bash";
      const stdout = execFileSync(
        shell === "bash" ? bash : shell,
        shell === "bash" ? ["-c", command] : powerShellArgs(command),
        { encoding: "utf8", windowsHide: true, timeout: 15000 },
      );
      expect(JSON.parse(stdout)).toEqual([
        "config",
        "grant",
        "--digest",
        digest,
        "--effects",
        '["files:read"]',
      ]);
    },
    30000,
  );
}
test("a digest absent from enabled project blocks reports device approval only", async () => {
  const { states } = await report([], true);
  expect(states).toMatchObject([{ state: "device_approved" }]);
}, 5000);
