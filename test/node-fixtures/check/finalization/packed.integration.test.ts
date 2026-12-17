import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packedConsumer } from "../../../integration/packed-consumer.ts";
import { environmentWithoutBun } from "../../../../tools/pack-smoke/environment.ts";

test("packed unscoped slow finalization returns the durable receipt", () => {
  const work = mkdtempSync(join(tmpdir(), "forge-finalization-proof-"));
  try {
    const node = Bun.which("node");
    if (!node) throw new Error("Node runtime required");
    const consumer = packedConsumer();
    const installed = join(consumer, "node_modules/@southbrick/forge");
    const env = environmentWithoutBun(node, {
      ...process.env,
      FORGE_DEVICE_ROOT: join(work, "device"),
    });
    for (const mode of ["lock", "write", "readback"] as const) {
      const result = spawnSync(
        node,
        [join(import.meta.dirname, "../finalization.mjs"), installed, mode],
        {
          cwd: consumer,
          env,
          encoding: "utf8",
          windowsHide: true,
          timeout: 30000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(result.stdout) as {
        budgetMs: number;
        returnedStatus: string;
        readBackBeforeReturn: boolean;
        durableAfterReopen: boolean;
        receiptStatus: string;
        timings: { writeMs: number; readbackMs: number };
      };
      expect(report.budgetMs).toBe(3000);
      expect(report.returnedStatus).toBe("NOT_EXECUTED");
      expect(report.readBackBeforeReturn).toBe(true);
      expect(report.durableAfterReopen).toBe(true);
      expect(report.receiptStatus).toBe("NOT_EXECUTED");
      expect(
        report.timings[mode === "readback" ? "readbackMs" : "writeMs"],
      ).toBeGreaterThanOrEqual(3500);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 120000);
