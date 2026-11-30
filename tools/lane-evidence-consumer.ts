import { isDeepStrictEqual as same } from "node:util";
import gateSchema from "../src/blocks/check/schemas/gate.output.json" with { type: "json" };
import observationSchema from "../src/blocks/check/schemas/pr-state.output.json" with { type: "json" };
import type { GateResult } from "../src/blocks/check/types.ts";
import { validateDeclaredWorkRecord } from "../src/blocks/work/state-families.ts";
import { validateWithSchema } from "../src/contract/schema.ts";
import {
  validateLeaseHolder,
  validateLeaseRecord,
  validateStateRecord,
} from "../src/generated/validators.ts";
import { record } from "../src/surface/dispatch.ts";
import { refuse } from "./lane-step-contract.ts";
import type {
  ConsumeResult,
  EvidenceStep,
  InspectRefusal,
  LaneStepContext,
} from "./lane-step-contract.ts";
import { StepFailure } from "./lane-step-runtime.ts";
import type { openStepRuntime } from "./lane-step-runtime.ts";

const reserveRefusals = new Set([
  "INPUT_INVALID",
  "INPUT_CONFLICT",
  "NOT_FOUND",
  "CONTEXT_MISSING",
  "LEASE_NOT_HELD",
  "LEASE_EXPIRED",
  "LEASE_STALE",
  "REVISION_CONFLICT",
]);

const incompleteGateReasons = new Set([
  "GITHUB_EVIDENCE_INVALID",
  "INVOCATION_TIMEOUT",
  "INVOCATION_CANCELLED",
]);

type Runtime = Awaited<ReturnType<typeof openStepRuntime>>;

async function performGate(runtime: Runtime, head: string) {
  const value = await runtime.call("check.gate", { pr: runtime.number });
  const invalid = () => new StepFailure("check.gate", "GATE_RESULT_INVALID");
  if (validateWithSchema(gateSchema, value).length) throw invalid();
  const gate = value as GateResult;
  if (gate.verdict === "PASS") {
    if (gate.head !== head || !gate.receipt || gate.reasons.length)
      throw invalid();
    return { result: "PASS", status: "merge-ready" } as const;
  }
  const reasons = [...new Set(gate.reasons.map(({ code }) => code))];
  if (
    !reasons.length ||
    reasons.some((code) => !/^[A-Z][A-Z_0-9]{0,63}$/.test(code))
  )
    throw invalid();
  if (
    gate.head !== head &&
    (gate.head !== "" ||
      !reasons.every((code) => incompleteGateReasons.has(code)))
  )
    throw invalid();
  const verdict = reasons.some((code) => incompleteGateReasons.has(code))
    ? "INCOMPLETE"
    : "FAIL";
  return {
    result: verdict,
    status: "gate",
    verdict,
    reasons: reasons.slice(0, 32),
  } as const;
}

export async function consumeEvidence(
  { issue, ...binding }: LaneStepContext,
  step: EvidenceStep,
  brief: string,
  runtime: Runtime,
  sample: () => Promise<InspectRefusal | undefined>,
): Promise<ConsumeResult> {
  let stage = "authority";
  let reservation: number | undefined;
  let revision = 0;
  let reserveSent = false;
  const expected = {
    ...binding,
    pr: step.pr,
    kind: step.kind,
    generation: step.generation,
  };
  const ref = { id: issue };
  const subject = `issue:work-${issue.split("-").at(-1)}`;
  const key = `lane-evidence:${subject.slice(6)}`;
  const uncertain = () => new StepFailure("evidence", "EVIDENCE_UNCERTAIN");
  async function perform() {
    switch (step.kind) {
      case "reserve-fix":
        return { result: "reserved", status: "fix-reserved" } as const;
      case "gate":
        stage = "gate";
        return await performGate(runtime, binding.head);
      case "ci-observe": {
        stage = "observe";
        const value = await runtime.call("pr.state", {
          url: step.pr,
          head: binding.head,
          branch: binding.branch,
        });
        const observed = record(value);
        const observation = observed?.verdict;
        if (
          (observation !== "ready" &&
            observation !== "waiting" &&
            observation !== "blocked") ||
          validateWithSchema(observationSchema, value).length ||
          observed?.head !== binding.head ||
          observed.pr !== runtime.number
        )
          throw new StepFailure("pr.state", "OBSERVATION_INVALID");
        return {
          result: "observed",
          status: "ci-observed",
          observation,
        } as const;
      }
    }
  }
  function evidence(raw: unknown) {
    const row = validateStateRecord(raw);
    if (
      !row.ok ||
      row.value.namespace !== "forge/work" ||
      row.value.key !== key ||
      !Number.isSafeInteger(row.value.revision) ||
      validateDeclaredWorkRecord(key, row.value.value)
    )
      throw uncertain();
    return { ...row.value, value: record(row.value.value)! };
  }
  async function show() {
    const row = record(await runtime.call("lane.show", ref));
    if (
      row?.issue !== issue ||
      row.worktree !== binding.workspace ||
      row.branch !== binding.branch ||
      row.brief !== brief ||
      row.attempt !== undefined
    )
      throw new StepFailure("lane", "CONTEXT_MISMATCH");
    return row;
  }
  async function sampleLocal() {
    const problem = await sample();
    if (problem) throw new StepFailure(problem.field, problem.code);
  }
  async function write(transition: "reserve" | "settle", result?: string) {
    const row = evidence(
      await runtime.call("lane.evidence", {
        ...ref,
        ...expected,
        transition,
        expectRevision: revision,
        ...(result === undefined ? {} : { reservation, result }),
      }),
    );
    if (row.revision !== revision + 1) throw uncertain();
    revision = row.revision;
    return row;
  }
  async function verifyBoundary(expected: ReturnType<typeof evidence>) {
    if (!same((await show()).evidence, expected)) throw uncertain();
    await runtime.checkPr();
    await sampleLocal();
  }
  try {
    const issueRow = record(await runtime.call("issue.show", ref));
    if (issueRow?.id !== issue || issueRow.status !== "open")
      throw new StepFailure("issue", "INPUT_CONFLICT");
    const row = await show();
    const lease = validateLeaseRecord(row.lease);
    if (!lease.ok || lease.value.subject !== subject || lease.value.releasedAt)
      throw new StepFailure("lease", "LEASE_NOT_HELD");
    if (!(Date.parse(lease.value.expiresAt) > Date.now()))
      throw new StepFailure("lease", "LEASE_EXPIRED");
    if (lease.value.generation !== step.generation)
      throw new StepFailure("lease", "LEASE_STALE");
    const { holder } = lease.value;
    const prior =
      row.evidence === undefined ? undefined : evidence(row.evidence);
    revision = prior?.revision ?? 0;
    if (prior?.value.phase === "reserved")
      return {
        ...refuse("evidence", "INPUT_CONFLICT"),
        stage,
        next: "reconcile-pending",
      };

    stage = "pr-preflight";
    await runtime.checkPr();
    stage = "reserve";
    await sampleLocal();
    reserveSent = true;
    const pending = await write("reserve");
    const writer = validateLeaseHolder(pending.value.holder);
    if (
      pending.value.phase !== "reserved" ||
      !writer.ok ||
      writer.value.session.id !== holder.session.id ||
      (holder.session.device === undefined
        ? !same(writer.value.actor, holder.actor)
        : writer.value.session.device !== holder.session.device) ||
      !same(pending.updatedBy, writer.value.actor) ||
      !same(pending.updatedBy, runtime.actor) ||
      Object.entries(expected).some(
        ([name, value]) => pending.value[name] !== value,
      )
    )
      throw uncertain();
    reservation = pending.value.reservation as number;

    stage = "pre-effect";
    await verifyBoundary(pending);
    const { result, ...handback } = await perform();

    stage = "settle";
    await runtime.checkPr();
    await sampleLocal();
    const settled = await write("settle", result);
    if (
      !same(settled.updatedBy, pending.updatedBy) ||
      !same(settled.value, { ...pending.value, phase: "settled", result })
    )
      throw uncertain();
    stage = "readback";
    await verifyBoundary(settled);
    return {
      ...handback,
      pr: step.pr,
      head: binding.head,
      reservation,
      revision: settled.revision,
    };
  } catch (error) {
    const failure = error instanceof StepFailure ? error : undefined;
    const pending =
      reserveSent &&
      !(
        stage === "reserve" &&
        failure?.field === "lane.evidence" &&
        reserveRefusals.has(failure.message)
      );
    const code =
      failure?.message ??
      (stage === "gate"
        ? "GATE_RESULT_INVALID"
        : stage === "observe"
          ? "OBSERVATION_INVALID"
          : pending
            ? "EVIDENCE_UNCERTAIN"
            : "UNAVAILABLE");
    const next = pending
      ? "reconcile-pending"
      : stage === "reserve" && code === "INPUT_CONFLICT"
        ? "paused"
        : "stop";
    return {
      ...refuse(failure?.field ?? stage, code),
      stage,
      next,
      ...(reservation === undefined ? {} : { reservation }),
    };
  } finally {
    try {
      await runtime.close();
    } catch {
      process.stderr.write(`${step.kind} runtime cleanup failed\n`);
    }
  }
}
