import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ownerKeys } from "../../src/assembly/owner-key.ts";
import { signPending } from "../../src/assembly/owner-sign.ts";
import { LocalState } from "../../src/assembly/state.ts";
import {
  enforcedApproval,
  ApprovalRequired,
} from "../../src/assembly/approval.ts";

test("only one CLI process can spend a signed owner policy request", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "forge-receipt-"));
  const deviceRoot = join(projectRoot, "device");
  const keys = ownerKeys(deviceRoot, 1024);
  const store = LocalState.deviceTrust(deviceRoot);
  try {
    const pass = Buffer.from("test race phrase");
    keys.init(pass, pass);
    keys.enforce(true, pass);
    const state = (await store.open(true))!.client("forge/core-approvals", {
      kind: "human",
      id: "local-cli",
    });
    const input = { unattended: [] };
    const options = { projectRoot, deviceRoot, state };
    const request = await enforcedApproval({
      ...options,
      op: "owner.policy",
      effects: ["block:write"],
      input,
      ask: "Disable unattended policy",
      relay: { id: "local-cli", harness: "local-cli", pid: 1 },
    }).catch((error: unknown) => {
      if (error instanceof ApprovalRequired) return error.request?.id;
      throw error;
    });
    if (typeof request !== "string") throw Error("No pending approval");
    await signPending({
      ...options,
      keys,
      request,
      prompt: (_text, run) => Promise.resolve(run(pass)),
    });
    const retry = () =>
      new Promise<boolean>((resolveResult, reject) => {
        const child = spawn(
          "node",
          [
            resolve(import.meta.dirname, "../../dist/bin/forge.js"),
            "owner",
            "policy",
            "--json",
            "--input",
            JSON.stringify({ ...input, approval: { request } }),
          ],
          {
            cwd: projectRoot,
            env: {
              ...process.env,
              HOME: projectRoot,
              FORGE_DEVICE_ROOT: deviceRoot,
              FORGE_HARNESS: "codex",
            },
            timeout: 15000,
          },
        );
        child.on("error", reject);
        child.on("close", (code) => resolveResult(code === 0));
      });
    expect(
      (await Promise.all([retry(), retry()])).filter(Boolean),
    ).toHaveLength(1);
    expect(state.get(request)?.value).toMatchObject({
      status: "used",
      method: "signed",
    });
  } finally {
    await store.close();
    rmSync(projectRoot, { recursive: true, force: true });
  }
}, 30000);
