import { test, expect } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceCall, deviceCommands } from "../../src/assembly/device.ts";
import { createAssembly } from "../../src/assembly/index.ts";
import { directApproval } from "../../src/assembly/approval.ts";
import type { InvocationRequest } from "../../src/generated/types.ts";

function request(op: string, input: unknown): InvocationRequest {
  return {
    schemaVersion: "forge.invocation/1",
    op,
    input,
    requestId: "r-1",
    caller: "human",
    context: {},
  };
}
test("even direct human-shaped requests on MCP and embedded hosts cannot access foreground device commands", async () => {
  const root = mkdtempSync(join(tmpdir(), "device-host-"));
  const host = await createAssembly({ root, deviceRoot: root, project: false });
  try {
    for (const catalog of [host.catalog, host.mcpCatalog]) {
      const names = catalog.list().map((entry) => entry.op);
      for (const { op } of deviceCommands) {
        expect(names).not.toContain(op);
        expect(await catalog.invoke(request(op, {}))).toMatchObject({
          ok: false,
          error: { code: "ACCESS_DENIED" },
        });
      }
    }
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test.skipIf(process.platform !== "linux")(
  "a shipped device command needs a local terminal, current grant and fresh proof for every attempt",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "device-test-"));
    const path = join(home, "docs"),
      deviceRoot = join(home, "private");
    mkdirSync(path);
    const content = "synthetic text for the owner";
    writeFileSync(join(path, "sample"), content);
    const receipts: unknown[] = [];
    let attended = false;
    let replay = false;
    let proof: ReturnType<typeof directApproval> | undefined;
    let attempts = 0;
    function run(op: string, input: unknown = {}) {
      attempts++;
      return deviceCall(
        request("device." + op, input),
        true,
        deviceRoot,
        home,
        (bound, ask) => {
          if (!replay)
            proof = directApproval({
              op: bound.op,
              input: bound.input as Record<string, unknown>,
              ask,
              deviceRoot,
              projectRoot: home,
              relay: { id: "local", harness: "cli", pid: 1 },
              method: "attended",
              state: {
                put(key, value) {
                  receipts.push(value);
                  return {
                    namespace: "test",
                    key,
                    value,
                    revision: 1,
                    updatedAt: new Date().toISOString(),
                    updatedBy: { kind: "human", id: "test" },
                  };
                },
              },
            });
          return Promise.resolve(proof);
        },
        { home, attended: () => attended },
      );
    }
    try {
      expect((await run("choose", { path })).ok).toBe(false);
      attended = true;
      const denied = await run("read", { name: "sample" });
      expect(denied.ok).toBe(false);
      expect(receipts).toHaveLength(0);
      expect((await run("choose", { path })).ok).toBe(true);
      expect(await run("list")).toMatchObject({
        ok: true,
        result: { files: ["sample"], truncated: false },
      });
      replay = true;
      expect((await run("list")).ok).toBe(false);
      replay = false;
      expect(await run("read", { name: "sample" })).toMatchObject({
        ok: true,
        result: { text: content, truncated: false },
      });
      replay = true;
      expect(await run("read", { name: "sample" })).toEqual(denied);
      replay = false;
      expect(await run("read", { name: "missing" })).toEqual(denied);
      expect((await run("forget")).ok).toBe(true);
      expect(await run("read", { name: "sample" })).toEqual(denied);
      const audit = readFileSync(
        join(deviceRoot, ".forge/device-access/audit.jsonl"),
        "utf8",
      );
      expect(audit.trim().split("\n")).toHaveLength(attempts);
      expect(audit).not.toContain(content);
      expect(JSON.stringify(receipts)).not.toContain(content);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  30000,
);
