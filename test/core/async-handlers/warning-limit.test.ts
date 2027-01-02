import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, spyOn, test } from "bun:test";
import { blockCapture } from "../../../src/assembly/capture.ts";
import { firstPartyBlocks } from "../../../src/assembly/first-party.ts";
import { createAssembly, localContext } from "../../../src/assembly/index.ts";
import { boundWarnings } from "../../../src/contract/warnings.ts";
import { Runtime } from "../../../src/core/runtime/index.ts";
import { validateResultEnvelope } from "../../../src/generated/validators.ts";
import type { ProcessPort } from "../../../src/ports/process.ts";
import { warnFormer } from "../../../src/surface/catalog.ts";
import { runCli } from "../../../src/surface/cli.ts";
import { stageBlock } from "../../blocks/memory/lib.ts";
import { candidate, fakeCatalog } from "../../surface/fixtures/catalog.ts";
import { fixture } from "./fixture.ts";

const cleanup = {
  code: "SERVICE_CLEANUP_FAILED",
  message: "owned service cleanup failed",
};
const omitted = (count: number) => ({
  code: "WARNINGS_OMITTED",
  message: `${count} warning rows omitted at the envelope limit.`,
});

async function supervised(runs: number, cleanups = 0) {
  const process: ProcessPort = {
    capability: "forge.process/v1",
    resolve: () => ({ kind: "resolved", path: "fake" }),
    run: () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        truncated: false,
        durationMs: 0,
        supervision: {
          mode: "supervised",
          backend: "process-group",
          supervisorPid: 123,
          stoppedPids: [124],
          confirmed: true,
          supervisorResidentBytes: 1024,
        },
      }),
  };
  const f = fixture(
    `async ({ input, services }) => { for (let i = 0; i < ${runs}; i++) await services.process.run({kind:'resolved',path:'fake'},[],{cwd:'/',env:{},timeoutMs:100,maxOutputBytes:100}); return input; }`,
  );
  const result = await f
    .runtime({
      services: (_instance, _context, scope) => {
        for (let i = 0; i < cleanups; i++)
          scope.onCleanup?.(() => Promise.reject(new Error("cleanup")));
        return Promise.resolve({ ownership: "borrowed", value: { process } });
      },
    })
    .invoke(f.request);
  expect(result.ok).toBe(true);
  expect(validateResultEnvelope(result)).toMatchObject({ ok: true });
  return result;
}

test("an operation with more than 32 warnings stays schema-valid and counts every one left out", async () => {
  const { warnings } = await supervised(40);
  expect(warnings).toHaveLength(32);
  expect(warnings.at(-1)).toEqual(omitted(9));
}, 5000);

test("exactly 32 warnings stay untouched and a 33rd is counted", async () => {
  const full = await supervised(32);
  expect(full.warnings.map(({ code }) => code)).toEqual(
    Array<string>(32).fill("PROCESS_SUPERVISION"),
  );
  const over = await supervised(33);
  expect(over.warnings).toHaveLength(32);
  expect(over.warnings.at(-1)).toEqual(omitted(2));
}, 5000);

test("cleanup warnings survive when the block already made 32", async () => {
  const { warnings } = await supervised(32, 2);
  expect(warnings).toHaveLength(32);
  expect(warnings.slice(0, 2)).toEqual([cleanup, cleanup]);
  expect(warnings.at(-1)).toEqual(omitted(3));
}, 5000);

test("a notice added to a full reply stays first, before cleanup warnings, with one exact total", async () => {
  const result = warnFormer(await supervised(40, 1), {
    op: "sample.run",
  } as Parameters<typeof warnFormer>[1]);
  expect(validateResultEnvelope(result)).toMatchObject({ ok: true });
  expect(result.warnings[0]?.code).toBe("OPERATION_DEPRECATED");
  expect(result.warnings[1]).toEqual(cleanup);
  expect(result.warnings).toHaveLength(32);
  expect(result.warnings.at(-1)).toEqual(omitted(11));
  expect(boundWarnings(result.warnings)).toEqual([...result.warnings]);
}, 5000);

test("the caller's order decides what is kept, and a total without a number stays a row", () => {
  const rows = [
    { code: "WARNINGS_OMITTED", message: "truncated" },
    ...Array<typeof cleanup>(40).fill(cleanup),
    { code: "WORK_FILE_MAP_TRUNCATED", message: "5 rows" },
  ];
  const bounded = boundWarnings(rows);
  expect(bounded).toHaveLength(32);
  expect(bounded[0]).toEqual(rows[0]);
  expect(bounded.at(-1)).toEqual(omitted(15));
}, 5000);

const deviceOnly = {
  code: "MEMORY_THIS_DEVICE_ONLY",
  message:
    "This answer covers only project notes kept on this device. They are not the shared notes, which can have the same ids; find shared notes with memory search level=project.",
};

test("device-only notice placed first survives at, below, and above 32 rows, with and without notices", async () => {
  const full = await supervised(32);
  const withFull = boundWarnings([deviceOnly, ...full.warnings]);
  expect(withFull).toHaveLength(32);
  expect(withFull[0]).toEqual(deviceOnly);
  expect(withFull.at(-1)).toEqual(omitted(2));

  const over = await supervised(33);
  const withOver = boundWarnings([deviceOnly, ...over.warnings]);
  expect(withOver).toHaveLength(32);
  expect(withOver[0]).toEqual(deviceOnly);
  expect(withOver.at(-1)).toEqual(omitted(3));

  const thirtyOne = await supervised(31);
  const exact = boundWarnings([deviceOnly, ...thirtyOne.warnings]);
  expect(exact).toHaveLength(32);
  expect(exact[0]).toEqual(deviceOnly);
  expect(exact.slice(1)).toEqual([...thirtyOne.warnings]);

  const five = await supervised(5);
  expect(boundWarnings(five.warnings)).toEqual([...five.warnings]);
  expect(boundWarnings([deviceOnly])).toEqual([deviceOnly]);
}, 5000);

test("real assembly path keeps device-only notice when 31 warnings meet a later call warning", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-warning-limit-root-"));
  const deviceRoot = mkdtempSync(join(tmpdir(), "forge-warning-limit-device-"));
  const staging = mkdtempSync(join(tmpdir(), "forge-warning-limit-stage-"));
  const shipped = fileURLToPath(firstPartyBlocks["forge/memory"]!);
  const staged = stageBlock("memory", staging);
  const open = blockCapture.open.bind(blockCapture);
  const capture = spyOn(blockCapture, "open").mockImplementation(
    (path, ...rest) => open(path === shipped ? staged : path, ...rest),
  );
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    "blocks:\n  memory:\n    config:\n      unknownKey: true\n",
  );
  writeFileSync(join(root, ".forge", "cloud.json"), "{}");
  const thirtyOne = Array.from({ length: 31 }, (_, i) => ({
    code: "PROCESS_SUPERVISION",
    message: `supervision ${i}`,
  }));
  const invoke = spyOn(Runtime.prototype, "invoke").mockResolvedValue({
    ok: true,
    op: "memory.list",
    status: "OK",
    result: { notes: [] },
    warnings: thirtyOne,
  });
  try {
    const assembly = await createAssembly({ root, deviceRoot });
    const answer = await assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: "warning-limit-real-path",
      op: "memory.list",
      input: { level: "project" },
      caller: "human",
      context: localContext(assembly, { kind: "human", id: "test" }),
    });
    expect(answer.ok).toBe(true);
    expect(validateResultEnvelope(answer)).toMatchObject({ ok: true });
    expect(answer.warnings).toHaveLength(32);
    expect(answer.warnings[0]?.code).toBe("CONFIG_KEY_IGNORED");
    expect(answer.warnings[1]?.code).toBe("MEMORY_THIS_DEVICE_ONLY");
    expect(answer.warnings.at(-1)).toEqual(omitted(2));
  } finally {
    invoke.mockRestore();
    capture.mockRestore();
    rmSync(root, { recursive: true, force: true });
    rmSync(deviceRoot, { recursive: true, force: true });
    rmSync(staging, { recursive: true, force: true });
  }
}, 15000);

test("renamed CLI command keeps the rename notice on stderr with 32 process reports and cleanup failure", async () => {
  const fullWithCleanup = await supervised(32, 1);
  const catalog = fakeCatalog(
    [
      candidate("sample.new", {
        cli: "sample.new",
        formerly: ["sample.old"],
      }),
    ],
    fullWithCleanup,
  );
  const answer = await runCli(catalog, ["sample", "old", "hello"]);
  expect(answer.stderr).toBe("This name is deprecated. Use sample.new.\n");
  expect(answer.envelope.warnings[0]?.code).toBe("OPERATION_DEPRECATED");
  expect(answer.envelope.warnings[1]).toEqual(cleanup);
  expect(answer.envelope.warnings).toHaveLength(32);
  expect(answer.envelope.warnings.at(-1)).toEqual(omitted(3));
  expect(validateResultEnvelope(answer.envelope)).toMatchObject({ ok: true });
}, 5000);
