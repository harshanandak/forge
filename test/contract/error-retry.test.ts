import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  bindContext,
  decideLease,
  requiredContextFields,
} from "../../src/contract/index.ts";
import { inputError } from "../../src/contract/input-error.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { failureEnvelope } from "../../src/core/runtime/index.ts";
import { operations as catalog } from "../../src/core/catalog/operations.ts";
import { operations as trust } from "../../src/core/trust/operations.ts";
import { operations as state } from "../../src/core/state/operations.ts";
import type {
  ForgeError,
  OperationDeclaration,
  RetryPosture,
} from "../../src/generated/types.ts";
import { alice, device, session, project, request } from "./lib/fixtures.ts";

const permanentOrUncertainWrite = ["never", "reconcile_first"];
const unavailableBeforeSendReadOrUncertainWrite = [
  "never",
  "safe",
  "reconcile_first",
];
const capacityOrLiveClaims = ["never", "reconcile_first"];
const revisionMismatchOrRetryableIdentityRace = [
  "never",
  "safe",
  "reconcile_first",
];
const allowed: Readonly<Record<string, readonly string[]>> = {
  CHECK_GATE_REFUSED: ["reconcile_first"],
  INVOCATION_CANCELLED: permanentOrUncertainWrite,
  INVOCATION_TIMEOUT: permanentOrUncertainWrite,
  PROVIDER_MISSING: permanentOrUncertainWrite,
  UNKNOWN_COMMAND: permanentOrUncertainWrite,
  INPUT_INVALID: permanentOrUncertainWrite,
  CONTEXT_MISSING: permanentOrUncertainWrite,
  INPUT_CONFLICT: permanentOrUncertainWrite,
  REVISION_CONFLICT: revisionMismatchOrRetryableIdentityRace,
  UNAVAILABLE: unavailableBeforeSendReadOrUncertainWrite,
  INTERNAL: unavailableBeforeSendReadOrUncertainWrite,
  STORAGE_LIMIT_EXCEEDED: capacityOrLiveClaims,
  LEASE_HELD: ["reconcile_first"],
  LEASE_STALE: ["reconcile_first"],
  LEASE_NOT_HELD: ["reconcile_first"],
  LEASE_EXPIRED: ["reconcile_first"],
  EFFECT_UNCERTAIN: ["reconcile_first"],
  STALE_SNAPSHOT: ["reconcile_first"],
  PROCESS_CLEANUP_FAILED: ["reconcile_first"],
  QUOTA_EXHAUSTED: ["safe"],
  RATE_LIMITED: ["safe"],
  MCP_BUSY: ["safe"],
  LOCK_CLEANUP_LIMIT: ["safe"],
};
function check(op: string, error: ForgeError, uncertain = false) {
  const values = Object.hasOwn(allowed, error.code)
    ? allowed[error.code]
    : ["never"];
  expect(values, op + " " + error.code).toContain(error.retry);
  if (uncertain) expect(error.retry, op).toBe("reconcile_first");
  else if (["INPUT_INVALID", "CONTEXT_MISSING"].includes(error.code))
    expect(error.retry, op).toBe("never");
}

test("every declared operation checks refused input, missing context and uncertain execution against retry policy", () => {
  const literal =
    /\bcode:\s*"([A-Z_0-9]+)",(?:[^{}"`]|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)*?\bretry:\s*"(safe|never|reconcile_first)"/g;
  const found = new Set<string>();
  for (const pattern of ["src/**/*.ts", "src/**/*.cts", "cloud/src/**/*.ts"])
    for (const path of new Bun.Glob(pattern).scanSync(".")) {
      if (path.startsWith("src/generated/")) continue;
      for (const match of readFileSync(path, "utf8").matchAll(literal)) {
        found.add(match[1]!);
        check(path, {
          code: match[1]!,
          message: "",
          retry: match[2] as RetryPosture,
        });
      }
    }
  expect(found.has("CONTEXT_MISSING")).toBe(true);
  expect(found.has("UNAVAILABLE")).toBe(true);
  const files = [
    ...new Bun.Glob("src/blocks/*/forge.block.json").scanSync("."),
    "src/core/config/operations.json",
  ];
  expect(files).toContain("src/blocks/work/forge.block.json");
  const groups = [
    catalog,
    trust,
    state,
    ...files.map(
      (file) =>
        (
          JSON.parse(readFileSync(file, "utf8")) as {
            operations: Record<string, OperationDeclaration>;
          }
        ).operations,
    ),
  ];
  const ambient = {
    actor: alice,
    device,
    session,
    project,
    leaseGeneration: 1,
    subjectVersion: "1",
  };
  for (const group of groups)
    for (const [op, declaration] of Object.entries(group)) {
      const invalid = inputError(op, [
        { pointer: "", keyword: "type", message: "expected object" },
      ]);
      check(op, invalid);
      const uncertain = failureEnvelope(
        request(op, {}, {}),
        new ForgeFailure(invalid),
        true,
      );
      if (uncertain.ok) throw Error(op);
      check(op, uncertain.error, true);
      for (const key of requiredContextFields(declaration)) {
        const partial = { ...ambient };
        Reflect.deleteProperty(partial, key);
        const bound = bindContext(declaration, partial);
        if (bound.ok) throw Error(op + " accepted missing " + key);
        check(op, bound.error);
      }
    }
}, 10000);

test("missing generation must be supplied before a held operation", () => {
  const result = decideLease(undefined, {
    subject: "issue:work-1",
    mode: "held",
    holder: { actor: alice, session },
    nowMs: 1,
  });
  if (result.ok) throw Error("accepted missing generation");
  check("held", result.error);
  expect(result.error.repair).toContain("forge ");
}, 1000);
