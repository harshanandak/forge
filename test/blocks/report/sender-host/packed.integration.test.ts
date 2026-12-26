import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { packedReportFixture } from "../packed-fixtures.ts";
import { removeSharedNode } from "../shared-node.ts";
import {
  jsonLines,
  seedSenderDevice,
  senderRun,
  senderWorkspace,
  waitFor,
} from "../sender/sender-packed.fixture.ts";

setDefaultTimeout(30_000);
afterAll(removeSharedNode, 60_000);
const windows = process.platform === "win32";
const hostFixture = join(import.meta.dirname, "host.mjs");
async function runHost(f: ReturnType<typeof packedReportFixture>) {
  const w = senderWorkspace(f);
  const run = senderRun(f, w, "host-ready", "ack");
  await seedSenderDevice(run.device, "ready");
  const result = spawnSync(
    w.spacedNode,
    [
      hostFixture,
      f.installed,
      f.root,
      run.device,
      f.home,
      w.preload,
      dirname(run.requests),
    ],
    {
      encoding: "utf8",
      env: run.env,
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    },
  );
  if (result.error) throw result.error;
  return { w, run, result };
}
function configure(f: ReturnType<typeof packedReportFixture>) {
  f.configure({
    work: { source: { builtin: "forge/work" } },
    memory: { source: { builtin: "forge/memory" } },
  });
}

test("packed_sender_host_launches_once_after_cli_commit", async () => {
  using f = packedReportFixture();
  configure(f);
  const { run, result } = await runHost(f);
  expect(result.status, result.stderr).toBe(0);
  const steps = result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  expect(steps.map(({ step, ok }) => ({ step, ok }))).toEqual([
    { step: "cli-report", ok: true },
  ]);
  expect(steps[0]).toMatchObject({ count: 1 });
  expect(steps.at(-1)?.launches).toBe(windows ? 0 : 1);
  expect(existsSync(join(dirname(run.requests), "terminal.log"))).toBe(false);
  if (!windows) {
    await waitFor(() => jsonLines(run.requests).length === 1);
    expect(jsonLines(run.requests)).toHaveLength(1);
  }
}, 30_000);
