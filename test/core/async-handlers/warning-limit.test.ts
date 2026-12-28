import { expect, test } from "bun:test";
import { boundWarnings } from "../../../src/contract/warnings.ts";
import { validateResultEnvelope } from "../../../src/generated/validators.ts";
import type { ProcessPort } from "../../../src/ports/process.ts";
import { warnFormer } from "../../../src/surface/catalog.ts";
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
  expect(bounded[0]).toEqual(rows[0]!);
  expect(bounded.at(-1)).toEqual(omitted(15));
}, 5000);
