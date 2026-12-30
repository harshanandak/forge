import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { control } from "../../src/assembly/serve/background.ts";
import { foreground } from "../../src/assembly/serve/commands.ts";
import { processStartTime } from "../../src/adapters/process/index.ts";
import manifest from "../../src/blocks/serve/forge.block.json" with { type: "json" };
import upInput from "../../src/blocks/serve/schemas/up-input.json" with { type: "json" };
import initInput from "../../src/blocks/serve/schemas/init-input.json" with { type: "json" };
import type { OperationDeclaration } from "../../src/generated/types.ts";
import { withoutAgentEnv } from "../support/agent-env.ts";

test("status and stop distinguish absent records from unreadable or invalid records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-record-"));
  try {
    const log = join(dir, "serve.log");
    for (const stop of [false, true])
      expect(await control(dir, stop)).toMatchObject({ running: false });
    for (const value of ["x".repeat(65537), "{", "{}"]) {
      writeFileSync(log, value, { mode: 0o600 });
      for (const stop of [false, true])
        await expect(control(dir, stop)).rejects.toThrow("serve.log");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 5000);

for (const verb of ["up", "status", "stop"] as const) {
  test(
    "home." + verb + " uses the declared serve operation",
    async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "forge-renamed-"));
      const declaredOp = `serve.${verb}` as const;
      const op = "home." + verb;
      try {
        writeFileSync(
          join(dataDir, "serve.log"),
          JSON.stringify({
            pid: process.pid,
            started: verb === "stop" ? "reused" : processStartTime(process.pid),
            id: "test",
          }),
          { mode: 0o600 },
        );
        const result = withoutAgentEnv(() =>
          foreground.get(declaredOp)!(
            {
              schemaVersion: "forge.invocation/1",
              requestId: "test",
              op,
              caller: "human",
              context: {},
              input:
                verb === "up"
                  ? { dataDir, project: "demo", background: true }
                  : { dataDir },
            },
            {
              op,
              declaredOp,
              admitted: true,
              declaration: manifest.operations[
                declaredOp
              ] as unknown as OperationDeclaration,
              docs: { title: op, summary: op },
              inputSchema: verb === "up" ? upInput : initInput,
            },
            {
              root: dataDir,
              stateRoot: dataDir,
              manifestRoot: dataDir,
              deviceRoot: dataDir,
            },
          ),
        );
        if (verb === "status")
          expect(await result).toMatchObject({ op, result: { running: true } });
        else
          await expect(result).rejects.toThrow(
            verb === "up" ? "forge home stop" : "forge home status",
          );
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
    5000,
  );
}
