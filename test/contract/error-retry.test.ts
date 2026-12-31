import { displayEnvelope } from "../../src/surface/result.ts";
import { refusalDetails } from "../../src/adapters/http/command-refusal.ts";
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
  ACCOUNT_BOUND: ["never"],
  ACCOUNT_COMMIT_IDENTITY: ["never"],
  ACCOUNT_GRAFTED_HISTORY: ["never"],
  ACCOUNT_HOST_UNSUPPORTED: ["never"],
  ACCOUNT_INTEGRITY: ["never"],
  ACCOUNT_RANGE_TOO_LARGE: ["never"],
  ACCOUNT_SHALLOW_HISTORY: ["never"],
  ACCOUNT_UNAVAILABLE: ["never"],
  ACCOUNT_UNBOUND: ["never"],
  ACCOUNT_UNKNOWN: ["never"],
  ACCOUNT_VERIFY_FAILED: ["never"],
  ADMIN_REQUIRED: ["never"],
  ADMISSION_REQUIRED: ["never"],
  APPROVAL_REQUIRED: ["never"],
  ATTACH_OVER_BUDGET: ["never"],
  ATTACH_RESPONSE_LIMIT: ["never"],
  ATTEMPT_SLOTS_FULL: ["never"],
  AUTHORIZATION_RATE_LIMITED: ["never"],
  AUTH_CONFIG_UNAVAILABLE: ["never"],
  AUTH_DEVICE_MISMATCH: ["never"],
  AUTH_EXPIRED: ["never"],
  AUTH_FORBIDDEN: ["never"],
  AUTH_INVALID: ["never"],
  AUTH_REQUIRED: ["never"],
  AUTH_REVOKED: ["never"],
  BASE_MOVED: ["never"],
  BASE_NOT_UPDATED: ["never"],
  BATCH_STOPPED: ["never"],
  BATCH_TOO_LARGE: ["never"],
  BINDING_AMBIGUOUS: ["never"],
  BINDING_AUDIENCE: ["never"],
  BINDING_EXPIRED: ["never"],
  BINDING_INVALID: ["never"],
  BINDING_POSSESSION: ["never"],
  BINDING_REPLAY: ["never"],
  BINDING_ZONE: ["never"],
  BLOCKED_BY: ["never"],
  BLOCK_EXECUTION_FAILED: ["never"],
  BLOCK_SOURCE_CHANGED: ["never"],
  BOARD_STATE_CLOSE_FAILED: ["never"],
  BUDGET_EXCEEDED: ["never"],
  BUDGET_TOO_SMALL: ["never"],
  CHECKPOINT_FORMAT_UNSUPPORTED: ["never"],
  CHECKPOINT_SKIPPED: ["never"],
  CLAIMED_BLOCKED: ["never"],
  CLAIM_BLOCKED: ["never"],
  CLAIM_TTL_CONFIG_MOVE: ["never"],
  CLOSED: ["never"],
  CLOUD_REPLY_CACHED: ["never"],
  CLOUD_REPLY_CACHE_UNAVAILABLE: ["never"],
  DEVICE_RENEWAL_FAILED: ["never"],
  COMMENT_REFUSED: ["never"],
  CONFIG_FORMATTING_LOST: ["never"],
  CONFIG_KEY_IGNORED: ["never"],
  CONTAINMENT_UNAVAILABLE: ["never"],
  CURSOR_STALE: ["never"],
  CUSTOM_BLOCK_LOCAL_ONLY: ["never"],
  DELIVERY_UNCERTAIN: ["never"],
  DIGEST_MISMATCH: ["never"],
  DOCTOR_SHARE_FAILED: ["never"],
  DOCTOR_FAILED: ["never"],
  DOOR_PATH_TOUCHED: ["never"],
  DRIFT_LOCAL_EDIT: ["never"],
  DUMP_CAPACITY: ["never"],
  DUMP_CHANGED: ["never"],
  DUMP_TOO_LARGE: ["never"],
  DUMP_UNSAFE_VALUE: ["never"],
  E2BIG: ["never"],
  E2EE_AUTH_TAG_INVALID: ["never"],
  E2EE_ENVELOPE_INVALID: ["never"],
  EFFECT_UNDECLARED: ["never"],
  ENOTDIR: ["never"],
  ENV_MISSING: ["never"],
  ERROR: ["never"],
  EXPIRED_INPUT: ["never"],
  FILE_INVALID: ["never"],
  FILE_MISSING: ["never"],
  GITHUB_BASE_CHANGED: ["never"],
  GITHUB_EVIDENCE_INVALID: ["never"],
  GITHUB_HEAD_SHARED: ["never"],
  GITHUB_HISTORY_INVALID: ["never"],
  GRANT_REQUIRED: ["never"],
  HEAD_MOVED: permanentOrUncertainWrite,
  HEAD_REVIEWERS_EMPTY: ["never"],
  HEAD_REVIEW_CONFLICT: ["never"],
  HEAD_REVIEW_FINDINGS: ["never"],
  HEAD_REVIEW_MISSING: ["never"],
  HELD: ["never"],
  HOSTED_EVIDENCE_HEAD_MISMATCH: ["never"],
  HOSTED_EVIDENCE_UNVERIFIED: ["never"],
  HOME_START_REFUSED: ["never"],
  HUMAN_REQUIRED: ["never"],
  ID_PREFIX_MISMATCH: ["never"],
  ID_PREFIX_UNAVAILABLE: ["never"],
  INTERFACE_INCOMPATIBLE: ["never"],
  INVALID_INPUT: ["never"],
  INVALID_POLICY: ["never"],
  INVALID_QUOTA: ["never"],
  ISSUE_NOT_COLLABORATIVE: ["never"],
  ISSUE_NOT_COMPETING: ["never"],
  ISSUE_LIST_CURSOR_UNAVAILABLE: ["never"],
  ISSUE_TOO_LARGE: ["never"],
  KMS_UNAVAILABLE: ["never"],
  LABEL_ORDER_TOO_LONG: ["never"],
  LEASE_REQUIRED: ["never"],
  LEVEL_REQUIRED: ["never"],
  LEVEL_UNAVAILABLE: ["never"],
  LIMIT_EXCEEDED: ["never"],
  LIMIT_REACHED: ["never"],
  LOCK_CLEANUP_PENDING: ["never"],
  LOGIN_REFUSED: ["never"],
  MANUAL_STEP: ["never"],
  MEMORY_INDEX_PURGE_FAILED: ["safe"],
  MCP_INSTALL_FAILED: ["never"],
  MEMORY_LOCAL_ONLY_NOTES: ["never"],
  MEMORY_LOCAL_ONLY_NOTES_UNKNOWN: ["never"],
  MEMORY_REFUSED: ["never"],
  MEMORY_SHARED: ["never"],
  MEMORY_THIS_DEVICE_ONLY: ["never"],
  MERGE_FILES_UNVERIFIABLE: ["never"],
  MERGE_UNVERIFIABLE: ["never"],
  METHOD_NOT_ALLOWED: ["never"],
  MISSING_POLICY: ["never"],
  NAME_RESERVED: ["never"],
  NOT_FOUND: permanentOrUncertainWrite,
  OPERATION_DEPRECATED: ["never"],
  NOUN_COLLISION: ["never"],
  NO_ELIGIBLE_TARGET: ["never"],
  OUTPUT_INVALID: ["never"],
  PARTICIPANT_NOT_INVITED: ["never"],
  PATH_UNSAFE: ["never"],
  MESH_TELEMETRY_INVALID: ["never"],
  PEER_IDENTITY_MISMATCH: ["never"],
  PIN_INVALID: ["never"],
  PIN_UNVERIFIED: ["never"],
  POLICY_ANCHOR_REQUIRED: ["never"],
  POLICY_EPOCH_CONFLICT: ["never"],
  POLICY_EPOCH_ROLLBACK: ["never"],
  POLICY_QUORUM_UNMET: ["never"],
  POLICY_RECOVERY_UNSUPPORTED: ["never"],
  POLICY_SIGNATURE_INVALID: ["never"],
  POLICY_STATE_CLOSE_FAILED: ["never"],
  POLICY_UNAVAILABLE: ["never"],
  PORTABLE_OBJECT_UNAVAILABLE: ["never"],
  PROCESS_LIMIT_EXCEEDED: ["never"],
  PROCESS_SUPERVISION: ["never"],
  PROJECT_CONFIG_UNAVAILABLE: ["never"],
  PROJECT_ID_CONFLICT: ["never"],
  PROJECT_MANIFEST_EXISTS: ["never"],
  PROJECT_MANIFEST_UNSAFE: ["never"],
  PROPOSAL_CHANGED: ["never"],
  PROTOTYPE_BRANCH: ["never"],
  PROVIDER_DENIED: ["never"],
  PR_IDENTITY_MISMATCH: ["never"],
  PR_NOT_FOUND: ["never"],
  PR_NOT_MERGEABLE: ["never"],
  PR_NOT_MERGED: ["never"],
  PR_UNLINKED: ["never"],
  RECEIPTS_UNAVAILABLE: ["never"],
  RECEIPT_HEAD_MISMATCH: ["never"],
  RECEIPT_INVALID: ["never"],
  RECEIPT_REQUIRED: ["never"],
  RECEIPT_SUPERSEDED: ["never"],
  RECOVERY_KEY_INVALID: ["never"],
  REGISTRATION_INVALID: ["never"],
  REGISTRATION_RATE_LIMITED: ["never"],
  REPLACED_NOTE: ["never"],
  REQUIRED_CHECKS_EMPTY: ["never"],
  REQUIRED_CHECK_FAILED: ["never"],
  REQUIRED_CHECK_MISSING: ["never"],
  REQUIRED_REVIEW_NOT_COVERED: ["never"],
  RESTORE_INVALID_ROW: ["never"],
  RESTORE_ROLLBACK: ["never"],
  RESTORE_TARGET_NOT_EMPTY: ["never"],
  RESTORE_TEXT_TOO_LONG: ["never"],
  RESTORE_TOO_LARGE: ["never"],
  REVISION_ROLLBACK: ["never"],
  ROUTE_UNAVAILABLE: ["never"],
  SCOPE_MISMATCH: ["never"],
  SECRET_APPROVAL_REQUIRED: ["never"],
  SECRET_CONSUMER_FAILED: ["never"],
  SECRET_DIGEST_MISMATCH: ["never"],
  SECRET_ENVELOPE_INVALID: ["never"],
  SECRET_FOUND: ["never"],
  MCP_COMMAND_MISSING: ["never"],
  SECRET_HEADER_UNSUPPORTED: ["never"],
  SECRET_HOST_NOT_ALLOWED: ["never"],
  SECRET_IN_ARGUMENT: ["never"],
  SECRET_LEASE_EXPIRED: ["never"],
  SECRET_PROVIDER: ["never"],
  SECRET_REFERENCE: ["never"],
  SECRET_UNDECLARED: ["never"],
  SERVICE_CLEANUP_FAILED: ["never"],
  SERVICE_EXPIRED: ["never"],
  SERVICE_MISSING: ["never"],
  SHARED_NOTES_TRUNCATED: ["never"],
  SHARED_NOTES_UNAVAILABLE: ["never"],
  SKILLS_READ_FAILED: ["never"],
  SKILLS_REMOVE_FAILED: ["never"],
  SKILLS_SKIPPED: ["never"],
  SKILLS_WRITE_FAILED: ["never"],
  STATE_FAMILY_AMBIGUOUS: ["never"],
  STATE_FAMILY_DECLARATION: ["never"],
  STATE_FAMILY_UNDECLARED: ["never"],
  STORE_DURABILITY: ["never"],
  STORE_NEWER: ["never"],
  STORE_NOT_IGNORED: ["never"],
  STORE_TRACKED: ["never"],
  STORE_UPGRADED: ["never"],
  TARGET_UNREADABLE: ["never"],
  TEAM_AUTHORIZATION_UNAVAILABLE: ["never"],
  TORN_SNAPSHOT: ["never"],
  TRACKED_INPUTS_DIRTY: ["never"],
  TRANSFER_CONFLICT: ["never"],
  TRANSPORT_UNREACHABLE: ["safe"],
  UNINITIALIZED: ["never"],
  UNKNOWN_ROLE: ["never"],
  UNKNOWN_VERSION: ["never"],
  UNRESOLVED_THREADS: ["never"],
  UNSUPPORTED: ["never"],
  UNTRUSTED_BUNDLE: ["never"],
  UNTRUSTED_NOTES: ["never"],
  VALUE_EXPANDS: ["never"],
  VERIFY_FAILED: ["never"],
  TOOLS_REMOVED: ["never"],
  WARNINGS_OMITTED: ["never"],
  WORK_FILE_MAP_TRUNCATED: ["never"],
  WORK_FILE_OVERLAP: ["never"],
  WRITE_RECOVERED: ["never"],
  WRITE_RECOVERY_OFF: ["never"],
  WRONG_SCOPE: ["never"],
  CHECK_FAIL: ["reconcile_first"],
  CHECK_INCOMPLETE: ["reconcile_first"],
  CHECK_NOT_EXECUTED: ["reconcile_first"],
  MERGE_UNVERIFIED: ["reconcile_first"],
  MERGE_FAILED: ["reconcile_first"],
  BLOCKS_NOT_READY: ["never"],
  ISSUE_LINT_FAILED: ["never"],
  SETUP_CHECK_FAILED: ["never"],
  MIGRATION_SCAN_INCOMPLETE: ["never"],
  LANE_CLEANUP_INCOMPLETE: ["reconcile_first"],
  TUNNEL_CLEANUP_INCOMPLETE: ["reconcile_first"],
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
  OUTBOX_ACK_NOT_RECORDED: ["reconcile_first"],
  OUTBOX_CONFLICT_NOT_RECORDED: ["reconcile_first"],
  EFFECT_UNCERTAIN: ["reconcile_first"],
  STALE_SNAPSHOT: ["reconcile_first"],
  PROCESS_CLEANUP_FAILED: ["reconcile_first"],
  QUOTA_EXHAUSTED: ["safe"],
  RATE_LIMITED: ["safe"],
  MCP_BUSY: ["safe"],
  LOCK_CLEANUP_LIMIT: ["safe"],
};
function check(op: string, error: ForgeError, uncertain = false) {
  const values = allowed[error.code];
  expect(values, op + " " + error.code).toContain(error.retry);
  if (uncertain) expect(error.retry, op).toBe("reconcile_first");
  else if (["INPUT_INVALID", "CONTEXT_MISSING"].includes(error.code))
    expect(error.retry, op).toBe("never");
}

function sourceFiles(pattern: string): string[] {
  return Array.from(new Bun.Glob(pattern).scanSync("."), (path) =>
    path.replaceAll("\\", "/"),
  );
}

test("every declared operation checks refused input, missing context and uncertain execution against retry policy", () => {
  const literal =
    /\bcode:\s*"([A-Z_0-9]+)",(?:[^{}"`]|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)*?\bretry:\s*"(safe|never|reconcile_first)"/g;
  const found = new Set<string>();
  for (const pattern of ["src/**/*.ts", "src/**/*.cts", "cloud/src/**/*.ts"])
    for (const path of sourceFiles(pattern)) {
      if (path.startsWith("src/generated/")) continue;
      const source = readFileSync(path, "utf8");
      for (const match of source.matchAll(
        /\b(?:code\s*:\s*|(?:refuse|failure|failed|fail|error|invalid|deny|reject|problem|conflict|refusal)\(\s*)"([A-Z_0-9]+)"/g,
      ))
        expect(allowed[match[1]!], path + " " + match[1]).toBeDefined();
      for (const match of source.matchAll(literal)) {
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
    ...sourceFiles("src/blocks/*/forge.block.json"),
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

test("only a refusal that is safe to repeat says to run the command again", () => {
  const repair = (retry: "safe" | "reconcile_first" | "never") => {
    const result = displayEnvelope(
      failureEnvelope(
        undefined,
        new ForgeFailure({ code: "UNAVAILABLE", message: "refused", retry }),
        false,
      ),
    );
    if (result.ok) throw Error("expected refusal");
    return result.error.repair;
  };
  expect(repair("safe")).toBe("Run the same forge command again.");
  expect(repair("reconcile_first")).toBeUndefined();
  expect(repair("never")).toBeUndefined();
}, 5000);

test("a command in the message needs no competing repair", () => {
  const result = displayEnvelope({
    ok: false,
    status: "FAIL",
    error: {
      code: "UNKNOWN_COMMAND",
      message: "Run forge template import delivery.",
      retry: "safe",
    },
    warnings: [],
  });
  if (result.ok) throw Error("expected refusal");
  expect(result.error.repair).toBeUndefined();
}, 1000);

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

test("only explicit safe retries permit repeat, even if an upstream disposition disagrees", () => {
  for (const retry of ["safe", "never", "reconcile_first", "unknown"]) {
    const reply = displayEnvelope({
      ok: false,
      status: "FAIL",
      warnings: [],
      error: {
        code: "UNAVAILABLE",
        message: "error",
        retry: retry as RetryPosture,
        disposition: { retry: "safe" },
      },
    });
    if (reply.ok) throw Error(retry);
    expect(reply.error.disposition).toEqual({
      retry: retry === "safe" ? "safe" : "unsafe",
    });
  }
  for (const code of ["INVOCATION_CANCELLED", "INVOCATION_TIMEOUT"]) {
    const reply = displayEnvelope(
      failureEnvelope(
        request("sample.write", {}, {}),
        new ForgeFailure({ code, message: "stopped", retry: "safe" }),
        true,
      ),
    );
    if (reply.ok) throw Error(code);
    expect(reply.error.retry).toBe("reconcile_first");
    expect(reply.error.disposition).toEqual({ retry: "unsafe" });
  }
}, 1000);

test("approval refusals accept legacy wire errors and only the matching new disposition", () => {
  const error = {
    code: "APPROVAL_REQUIRED",
    message: "approval",
    retry: "never",
  };
  const read = (extra: object) =>
    refusalDetails(
      error.code,
      { op: "lane.resume", input: {} },
      { ...error, ...extra },
      "unused",
    );
  expect(read({})).toEqual({});
  expect(read({ disposition: { retry: "unsafe" } })).toEqual({});
  expect(read({ disposition: { retry: "safe" } })).toBeUndefined();
  expect(
    read({ disposition: { retry: "unsafe", extra: true } }),
  ).toBeUndefined();
  expect(read({ extra: true })).toBeUndefined();
}, 1000);
