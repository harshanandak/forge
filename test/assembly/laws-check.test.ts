// `forge laws check` through the real assembly: the report is the result, and the exit code follows
// the other report operations: 0 when every law is enforced, 1 when a law is broken or the laws
// section is malformed, 2 when a law is written down but nothing enforces it.
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockCapture } from "../../src/assembly/capture.ts";
import { createAssembly, localCall } from "../../src/assembly/index.ts";
import { runCli } from "../../src/surface/cli.ts";

setDefaultTimeout(30_000);

const CODEX = "chatgpt-codex-connector[bot]";
const GATE = "/blocks/check/config/gate";

async function run(
  laws: unknown,
  checkBlock: Record<string, unknown> = {},
  prepareDeviceRoot?: (deviceRoot: string) => void,
) {
  const root = mkdtempSync(join(tmpdir(), "forge-laws-check-"));
  mkdirSync(join(root, ".forge"));
  const text = JSON.stringify({
    schemaVersion: "forge.config/1",
    blocks: {
      check: {
        source: { builtin: "forge/check" },
        ...checkBlock,
        config: { commands: {}, gate: { headReviewers: [CODEX] } },
      },
    },
    laws,
  });
  writeFileSync(join(root, ".forge/config.yaml"), text);
  const deviceRoot = join(root, "device");
  prepareDeviceRoot?.(deviceRoot);
  // The source tree has no built entry.cjs, so without a built package the check block would be
  // unavailable; stub only that file, as the other assembly tests do. Everything else is real,
  // including the manifest's `enforces` and the block's config schema.
  const open = blockCapture.open.bind(blockCapture);
  const capture = spyOn(blockCapture, "open").mockImplementation((path) => {
    const handle = open(path);
    return {
      ...handle,
      value: {
        ...handle.value,
        read: (name, budget) =>
          name.endsWith(".cjs")
            ? new TextEncoder().encode("module.exports={};")
            : handle.value.read(name, budget),
      },
    };
  });
  const assembly = await createAssembly({
    root,
    deviceRoot,
    providers: { env: {} },
  });
  try {
    return await runCli(
      assembly.catalog,
      ["laws", "check"],
      localCall(assembly),
    );
  } finally {
    await assembly.close();
    capture.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
}

const merge = (requires: Record<string, unknown>) => ({
  says: "a merge law",
  at: "merge",
  requires,
});

test("laws check exits 0 when every law is enforced", async () => {
  const { envelope, exitCode } = await run({
    "codex-reviews": merge({ [`${GATE}/headReviewers`]: { contains: CODEX } }),
  });
  expect(envelope, JSON.stringify(envelope)).toMatchObject({
    ok: true,
    result: { verdict: "PASS", summary: { enforced: 1 } },
  });
  expect(exitCode).toBe(0);
});

test("laws check exits 1 and keeps the report when a law is broken", async () => {
  const { envelope, exitCode } = await run({
    "needs-receipt": merge({ [`${GATE}/receiptChecks`]: { nonEmpty: true } }),
  });
  expect(envelope, JSON.stringify(envelope)).toMatchObject({
    ok: false,
    status: "FAIL",
    error: { code: "LAWS_BROKEN" },
    result: { verdict: "FAIL", summary: { broken: 1 } },
  });
  expect(exitCode).toBe(1);
});

test("laws check exits 2 and keeps the report when a law has no enforcer", async () => {
  const { envelope, exitCode } = await run({
    "tests-first": {
      says: "tests pass before every push",
      at: "push",
      requires: { "/values/tests": { equals: true } },
    },
  });
  expect(envelope, JSON.stringify(envelope)).toMatchObject({
    ok: false,
    status: "INCOMPLETE",
    error: { code: "LAWS_UNENFORCED" },
    result: { verdict: "INCOMPLETE", summary: { unenforced: 1 } },
  });
  expect(exitCode).toBe(2);
});

test("laws check exits 2 when the check instance is disabled, though its values hold", async () => {
  const { envelope, exitCode } = await run(
    {
      "codex-reviews": merge({
        [`${GATE}/headReviewers`]: { contains: CODEX },
      }),
    },
    { enabled: false },
  );
  expect(envelope, JSON.stringify(envelope)).toMatchObject({
    ok: false,
    status: "INCOMPLETE",
    error: { code: "LAWS_UNENFORCED" },
    result: {
      verdict: "INCOMPLETE",
      laws: [{ id: "codex-reviews", status: "unenforced" }],
    },
  });
  expect(exitCode).toBe(2);
});

test("laws check refuses when trust state is unavailable, as config show does", async () => {
  let storePath = "";
  const { envelope, exitCode } = await run(
    {
      "codex-reviews": merge({
        [`${GATE}/headReviewers`]: { contains: CODEX },
      }),
    },
    {},
    (deviceRoot) => {
      storePath = join(deviceRoot, "trust.sqlite");
      mkdirSync(storePath, { recursive: true });
    },
  );
  expect(envelope, JSON.stringify(envelope)).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE", retry: "never" },
  });
  if (envelope.ok) throw Error("Expected unavailable trust store");
  expect(envelope.error.message).toContain(storePath);
  expect(envelope.error.message).toContain(
    "is a directory, expected the Forge store file; move or delete it",
  );
  expect(envelope).not.toHaveProperty("result");
  expect(exitCode).toBe(1);
});
