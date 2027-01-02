import { expect, test } from "bun:test";
import entry from "../../../src/blocks/check/entry.cts";
import { interpretResult } from "../../../src/blocks/check/host.ts";
import { hash } from "../../../src/blocks/check/receipt.ts";
import { checkCrypto } from "../../../src/blocks/check/support.ts";
import type { CatalogServices } from "../../../src/blocks/check/services.ts";
import type {
  CheckConfig,
  CheckReceipt,
  CheckRun,
  CheckStatus,
  VerifyInput,
  VerifyResult,
} from "../../../src/blocks/check/types.ts";
import type { HandlerArgs } from "../../../src/contract/author.ts";
import type { StateRecord } from "../../../src/generated/types.ts";
import { validateWithSchema } from "../../../src/contract/schema.ts";
import { validateBlockManifest } from "../../../src/contract/index.ts";
import { exitCode } from "../../../src/surface/result.ts";
import manifest from "../../../src/blocks/check/forge.block.json" with { type: "json" };
import verifyInput from "../../../src/blocks/check/schemas/verify.input.json" with { type: "json" };
import verifyOutput from "../../../src/blocks/check/schemas/verify.output.json" with { type: "json" };
import { createRunnerOutput } from "../../../src/adapters/runner-output/index.ts";

const ID_1 = "11111111-1111-4111-8111-111111111111";
const ID_2 = "22222222-2222-4222-8222-222222222222";
const ID_3 = "33333333-3333-4333-8333-333333333333";
const SUBJECT = "a".repeat(40);
const OTHER_SUBJECT = "b".repeat(40);
const DIGEST = `sha256:${"c".repeat(64)}`;
const handlers = entry as unknown as {
  "check.verify"(
    args: HandlerArgs<VerifyInput, CheckConfig, CatalogServices>,
  ): VerifyResult;
};

const config: CheckConfig = {
  commands: { test: { argv: ["tool", "-v"] } },
  timeoutMs: 1000,
  maxOutputBytes: 8192,
  outputHeadBytes: 1024,
  outputTailBytes: 1024,
  maxMetadataBytes: 32768,
  maxReceiptBytes: 262144,
  report: "auto",
  stopOnFailure: true,
  inputs: [],
  maxInputBytes: 4096,
  environment: [],
};

function makeRun(name: string, status: CheckStatus): CheckRun {
  const evidence = {
    head: "",
    tail: "",
    encoding: "base64" as const,
    totalBytes: 0,
    digest: DIGEST,
    complete: true,
  };
  return {
    name,
    argv: ["tool", "-v"],
    executable: "tool",
    status,
    testCount: status === "PASS" ? 1 : 0,
    exitCode: status === "PASS" ? 0 : status === "FAIL" ? 1 : null,
    signal: null,
    timedOut: false,
    truncated: false,
    stdout: "secret output",
    stderr: "secret err",
    stdoutEvidence: status === "NOT_EXECUTED" ? null : evidence,
    stderrEvidence: status === "NOT_EXECUTED" ? null : evidence,
    durationMs: 1,
    reason: status === "PASS" ? "ok" : "failed",
  };
}

function makeReceipt(options: {
  id: string;
  subject?: string;
  checkedAt?: string;
  status?: CheckStatus;
  reason?: string;
  checkName?: string;
}): CheckReceipt {
  const status = options.status ?? "PASS";
  const checkName = options.checkName ?? "test";
  const body = {
    version: 1 as const,
    id: options.id,
    status,
    subject: options.subject ?? SUBJECT,
    checkedAt: options.checkedAt ?? "2027-01-01T00:00:00.000Z",
    checked: [{ name: checkName, status }],
    reason: options.reason ?? (status === "PASS" ? "ok" : "failed"),
    inputsDigest: DIGEST,
    runs: [makeRun(checkName, status)],
  };
  return { ...body, digest: hash(body) };
}

function makeStore(entries: readonly (readonly [string, unknown])[]) {
  const records = new Map<string, StateRecord>();
  let writes = 0;
  for (const [key, value] of entries) {
    records.set(key, {
      namespace: "forge/check",
      key,
      value,
      revision: 1,
      updatedAt: "2027-01-01T00:00:00.000Z",
      updatedBy: { kind: "human", id: "fixture" },
    });
  }
  const services: CatalogServices = {
    crypto: checkCrypto,
    output: createRunnerOutput(),
    files: {
      root: "/clone",
      read: () => undefined,
      snapshot: () => Promise.resolve({ head: SUBJECT, filesDigest: DIGEST }),
    },
    environment: { select: () => ({}) },
    process: {
      capability: "forge.process/v1",
      resolve: (path) => ({ kind: "resolved", path }),
      run: () => {
        throw new Error("must not run commands");
      },
    },
    state: {
      get: (key) => records.get(key),
      list: (prefix) =>
        [...records.values()].filter((record) => record.key.startsWith(prefix)),
      events: () => [],
      put: () => {
        writes++;
        throw new Error("must not write state");
      },
    },
  };
  const verify = (input: VerifyInput) =>
    handlers["check.verify"]({
      input,
      config,
      services,
      signal: new AbortController().signal,
      deadline: Date.now() + 1000,
    });
  return { services, verify, writes: () => writes };
}

test("check.verify accepts a passing receipt without leaking output", () => {
  const receipt = makeReceipt({ id: ID_1 });
  const store = makeStore([[`runs/${ID_1}`, receipt]]);
  const result = store.verify({ id: ID_1 });
  expect(result).toEqual({
    ok: true,
    id: ID_1,
    subject: SUBJECT,
    checkedAt: receipt.checkedAt,
  });
  expect(Object.keys(result).sort()).toEqual([
    "checkedAt",
    "id",
    "ok",
    "subject",
  ]);
  expect(store.verify({ id: ID_1, subject: SUBJECT })).toEqual(result);
  expect(store.writes()).toBe(0);
  expect(validateWithSchema(verifyOutput, result)).toEqual([]);
}, 1000);

test("check.verify returns not_found when the receipt does not exist", () => {
  const store = makeStore([]);
  expect(store.verify({ id: ID_1 })).toEqual({
    ok: false,
    reason: "not_found",
  });
}, 1000);

test("check.verify returns damaged for tampered, mismatched, or malformed records", () => {
  const valid = makeReceipt({ id: ID_1 });
  for (const value of [
    "not-an-object",
    { ...valid, status: "FAIL" },
    { ...valid, id: ID_2 },
    (() => {
      const { digest: _digest, ...body } = valid;
      const badDate = { ...body, checkedAt: "not-a-date" };
      return { ...badDate, digest: hash(badDate) };
    })(),
  ]) {
    const store = makeStore([[`runs/${ID_1}`, value]]);
    expect(store.verify({ id: ID_1 })).toEqual({
      ok: false,
      reason: "damaged",
    });
  }
}, 1000);

test("check.verify returns not_passed for FAIL, INCOMPLETE, and NOT_EXECUTED", () => {
  for (const status of ["FAIL", "INCOMPLETE", "NOT_EXECUTED"] as const) {
    const store = makeStore([
      [`runs/${ID_1}`, makeReceipt({ id: ID_1, status })],
    ]);
    expect(store.verify({ id: ID_1 })).toEqual({
      ok: false,
      reason: "not_passed",
    });
  }
}, 1000);

test("check.verify returns uncommitted_changes for dirty tracked input markers", () => {
  for (const status of ["PASS", "FAIL"] as const) {
    const receipt = makeReceipt({
      id: ID_1,
      status,
      reason: "TRACKED_INPUTS_DIRTY:src/index.ts",
    });
    const store = makeStore([[`runs/${ID_1}`, receipt]]);
    expect(store.verify({ id: ID_1 })).toEqual({
      ok: false,
      reason: "uncommitted_changes",
    });
  }
}, 1000);

test("check.verify returns different_subject on commit mismatch including case", () => {
  const store = makeStore([[`runs/${ID_1}`, makeReceipt({ id: ID_1 })]]);
  expect(store.verify({ id: ID_1, subject: OTHER_SUBJECT })).toEqual({
    ok: false,
    reason: "different_subject",
  });
  expect(store.verify({ id: ID_1, subject: SUBJECT.toUpperCase() })).toEqual({
    ok: false,
    reason: "different_subject",
  });
}, 1000);

test("check.verify returns superseded when a newer blocking receipt shares a check", () => {
  const older = makeReceipt({
    id: ID_1,
    checkedAt: "2027-01-01T00:00:00.000Z",
    checkName: "test",
  });
  for (const blocker of [
    makeReceipt({
      id: ID_2,
      checkedAt: "2027-01-01T00:01:00.000Z",
      status: "FAIL",
      checkName: "test",
    }),
    makeReceipt({
      id: ID_2,
      checkedAt: "2027-01-01T00:01:00.000Z",
      status: "INCOMPLETE",
      checkName: "test",
    }),
    makeReceipt({
      id: ID_2,
      checkedAt: "2027-01-01T00:01:00.000Z",
      status: "PASS",
      reason: "TRACKED_INPUTS_DIRTY:a.ts",
      checkName: "test",
    }),
  ]) {
    const store = makeStore([
      [`runs/${ID_1}`, older],
      [`runs/${ID_2}`, blocker],
    ]);
    expect(store.verify({ id: ID_1 })).toEqual({
      ok: false,
      reason: "superseded",
    });
  }
}, 1000);

test("check.verify ignores newer PASS, unrelated failures, and damaged sibling records", () => {
  const older = makeReceipt({
    id: ID_1,
    checkedAt: "2027-01-01T00:00:00.000Z",
    checkName: "test",
  });
  const newerPass = makeReceipt({
    id: ID_2,
    checkedAt: "2027-01-01T00:01:00.000Z",
    status: "PASS",
    checkName: "test",
  });
  const unrelatedFail = makeReceipt({
    id: ID_3,
    checkedAt: "2027-01-01T00:02:00.000Z",
    status: "FAIL",
    checkName: "lint",
  });
  const store = makeStore([
    [`runs/${ID_1}`, older],
    [`runs/${ID_2}`, newerPass],
    [`runs/${ID_3}`, unrelatedFail],
    ["runs/44444444-4444-4444-8444-444444444444", { corrupt: true }],
  ]);
  expect(store.verify({ id: ID_1 })).toEqual({
    ok: true,
    id: ID_1,
    subject: SUBJECT,
    checkedAt: older.checkedAt,
  });
}, 1000);

test("check.verify manifest, schemas, and exit codes align", () => {
  expect(validateBlockManifest(manifest).ok).toBe(true);
  expect(validateWithSchema(verifyInput, { id: ID_1 })).toEqual([]);
  expect(
    validateWithSchema(verifyInput, { id: ID_1, subject: SUBJECT }),
  ).toEqual([]);
  expect(validateWithSchema(verifyInput, { id: "bad" }).length).toBeGreaterThan(
    0,
  );
  const receipt = makeReceipt({ id: ID_1 });
  const okEnvelope = interpretResult(
    { declaredOp: "check.verify", instance: "check" },
    {
      ok: true,
      op: "check.verify",
      status: "OK",
      result: {
        ok: true,
        id: ID_1,
        subject: SUBJECT,
        checkedAt: receipt.checkedAt,
      },
      warnings: [],
    },
  );
  expect(exitCode(okEnvelope)).toBe(0);
  const refused = { ok: false, reason: "not_passed" } as const;
  expect(validateWithSchema(verifyOutput, refused)).toEqual([]);
  const failEnvelope = interpretResult(
    { declaredOp: "check.verify", instance: "check" },
    {
      ok: true,
      op: "check.verify",
      status: "OK",
      result: refused,
      warnings: [],
    },
  );
  expect(failEnvelope.ok).toBe(false);
  expect(failEnvelope.status).toBe("FAIL");
  expect(exitCode(failEnvelope)).toBe(1);
}, 1000);
