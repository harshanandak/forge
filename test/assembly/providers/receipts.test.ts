import { expect, test } from "bun:test";
import { createReceiptsService } from "../../../src/assembly/providers.ts";
import { hash } from "../../../src/blocks/check/receipt.ts";

test("verified receipt reads preserve subject and reject a tampered subject", () => {
  const body = {
    version: 1,
    id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    status: "NOT_EXECUTED",
    subject: "a".repeat(40),
    checkedAt: "2026-10-28T00:00:00Z",
    checked: [],
    reason: "No checks selected",
    inputsDigest: `sha256:${"b".repeat(64)}`,
    runs: [],
  };
  let value = { ...body, digest: hash(body) };
  const service = createReceiptsService(
    {
      op: "fixture.read",
      effects: [],
      signal: new AbortController().signal,
      deadline: Date.now() + 1000,
      processContainment: "supervised",
    },
    {
      get: (key) =>
        key === `runs/${body.id}`
          ? {
              namespace: "forge/check",
              key,
              value,
              revision: 1,
              updatedAt: body.checkedAt,
              updatedBy: { kind: "human", id: "test" },
            }
          : undefined,
      list: () => [],
    },
  );
  expect(service.get(body.id)).toEqual({
    id: body.id,
    status: body.status,
    subject: body.subject,
    checked: [],
  });
  expect(service.get("absent")).toBeUndefined();
  expect(Object.keys(service)).toEqual(["get", "supersededBy"]);
  expect(service.supersededBy(body.id)).toBeUndefined();
  value = { ...value, subject: "c".repeat(40) };
  expect(() => service.get(body.id)).toThrow("Receipt integrity failed");
}, 1000);

function receiptRun(name: string, status: "PASS" | "FAIL") {
  const evidence = {
    head: "",
    tail: "",
    encoding: "base64",
    totalBytes: 0,
    digest: `sha256:${"0".repeat(64)}`,
    complete: true,
  };
  return {
    name,
    argv: ["true"],
    executable: "/bin/true",
    status,
    testCount: status === "PASS" ? 1 : null,
    exitCode: status === "PASS" ? 0 : 1,
    signal: null,
    timedOut: false,
    truncated: false,
    stdout: "",
    stderr: "",
    stdoutEvidence: evidence,
    stderrEvidence: evidence,
    durationMs: 1,
    reason: "run",
  };
}

function signedReceipt(
  id: string,
  status: "PASS" | "FAIL",
  checkedAt: string,
  subject: string,
  checks: readonly (readonly [string, "PASS" | "FAIL"])[],
) {
  const body = {
    version: 1,
    id,
    status,
    subject,
    checkedAt,
    checked: checks.map(([name, checkStatus]) => ({
      name,
      status: checkStatus,
    })),
    reason: "Results of declared commands",
    inputsDigest: `sha256:${"b".repeat(64)}`,
    runs: checks.map(([name, checkStatus]) => receiptRun(name, checkStatus)),
  };
  return { ...body, digest: hash(body) };
}

test("supersededBy names a newer FAIL for the same check and subject only", () => {
  const subject = "a".repeat(40);
  const otherSubject = "c".repeat(40);
  const passId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1";
  const failId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2";
  const newerPassId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3";
  const otherCheckFailId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa4";
  const otherHeadFailId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa5";
  const values = new Map<string, ReturnType<typeof signedReceipt>>([
    [
      passId,
      signedReceipt(passId, "PASS", "2026-10-28T00:00:00Z", subject, [
        ["ci", "PASS"],
      ]),
    ],
    [
      failId,
      signedReceipt(failId, "FAIL", "2026-10-28T01:00:00Z", subject, [
        ["ci", "FAIL"],
      ]),
    ],
  ]);
  const record = (
    key: string,
    value: typeof values extends Map<string, infer T> ? T : never,
  ) => ({
    namespace: "forge/check",
    key,
    value,
    revision: 1,
    updatedAt: "2026-10-28T00:00:00Z",
    updatedBy: { kind: "human", id: "test" } as const,
  });
  const getCalls: string[] = [];
  const service = createReceiptsService(
    {
      op: "fixture.read",
      effects: [],
      signal: new AbortController().signal,
      deadline: Date.now() + 1000,
      processContainment: "supervised",
    },
    {
      get: (key) => {
        getCalls.push(key);
        const id = key.slice(5);
        const value = values.get(id);
        return value === undefined ? undefined : record(key, value);
      },
      list: (prefix = "") =>
        [...values.entries()]
          .filter(([id]) => `runs/${id}`.startsWith(prefix))
          .map(([id, value]) => record(`runs/${id}`, value)),
    },
  );
  expect(service.supersededBy(passId)).toMatchObject({
    id: failId,
    status: "FAIL",
    subject,
  });
  expect(getCalls).toEqual([`runs/${passId}`]);
  expect(service.supersededBy(failId)).toBeUndefined();
  values.set(
    newerPassId,
    signedReceipt(newerPassId, "PASS", "2026-10-28T02:00:00Z", subject, [
      ["ci", "PASS"],
    ]),
  );
  expect(service.supersededBy(passId)).toBeUndefined();
  values.set(
    otherCheckFailId,
    signedReceipt(otherCheckFailId, "FAIL", "2026-10-28T03:00:00Z", subject, [
      ["lint", "FAIL"],
    ]),
  );
  values.set(
    otherHeadFailId,
    signedReceipt(
      otherHeadFailId,
      "FAIL",
      "2026-10-28T04:00:00Z",
      otherSubject,
      [["ci", "FAIL"]],
    ),
  );
  expect(service.supersededBy(newerPassId)).toBeUndefined();
  expect(service.supersededBy(passId)).toBeUndefined();
  const damagedOtherId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa6";
  const damagedSameId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa7";
  values.set(damagedOtherId, {
    ...signedReceipt(
      damagedOtherId,
      "FAIL",
      "2026-10-28T05:00:00Z",
      otherSubject,
      [["ci", "FAIL"]],
    ),
    subject: otherSubject,
    reason: "tampered",
  });
  values.set(damagedSameId, {
    ...signedReceipt(damagedSameId, "FAIL", "2026-10-28T05:00:00Z", subject, [
      ["ci", "FAIL"],
    ]),
    reason: "tampered",
  });
  getCalls.length = 0;
  expect(service.supersededBy(passId)).toBeUndefined();
  expect(getCalls).toEqual([`runs/${passId}`]);
}, 1000);
