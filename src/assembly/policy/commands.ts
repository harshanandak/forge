import { requirePolicy } from "../../registration.ts";
import { readFileChunks } from "../../adapters/fs/index.ts";
import {
  verifyTeamPolicy,
  evaluateTeamPolicy,
  type TeamPolicyRole,
  type TeamPolicyAnchor,
} from "../../core/team-policy/index.ts";
import { bindContext } from "../../contract/context.ts";
import { quoteDisplayText } from "../../contract/display-text.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { validateWithSchema } from "../../contract/schema.ts";
import { refuse } from "../../core/trust/index.ts";
import type { Actor, Warning } from "../../generated/types.ts";
import { consumeOwnerApproval } from "../approval.ts";
import { cloudBinding } from "../cloud-binding.ts";
import type { ForegroundHandler } from "../first-party.ts";
import { readProjectManifest } from "../project-manifest.ts";
import { LocalState } from "../state.ts";

const notice = "Forge records cooldowns, but no Forge rule reads them yet.";

const handler =
  (
    mode: "cool" | "lock" | "show",
    execute: (
      store: ReturnType<ReturnType<typeof requirePolicy>["policyCooldowns"]>,
      args: Record<string, unknown>,
      actor: Actor,
    ) => object,
  ): ForegroundHandler =>
  async ({ op, input, context, dryRun }, target, paths, signal) => {
    const { root, stateRoot, manifestRoot, deviceRoot } = paths;
    const bound = bindContext(target.declaration, context);
    if (!bound.ok) throw new ForgeFailure(bound.error);
    if (
      bound.context.variant !== "project" ||
      bound.context.project.id !== root
    )
      refuse("INPUT_CONFLICT", "Policy context belongs to another project.");
    const { actor } = bound.context;
    if (dryRun && target.declaration.effects.length > 0)
      refuse("UNAVAILABLE", "This operation has no dry-run contract.");
    if (validateWithSchema(target.inputSchema, input, "redacted").length > 0)
      refuse("INPUT_INVALID", "Invalid policy arguments.");
    const args = input as Record<string, unknown>;
    const localProject = () => {
      if (cloudBinding(root, undefined, undefined, stateRoot).kind === "bound")
        refuse("UNAVAILABLE", "Policy requires a local Forge project.");
      return readProjectManifest(manifestRoot)?.id;
    };
    const project = localProject();
    if (!project) refuse("CONTEXT_MISSING", "Initialize the Forge project.");
    if (mode === "cool") {
      requirePolicy().parseCooldownDurationMs(args.for as string);
      const ask = (format: (text: string) => string) =>
        `Record a cooldown for policy rule ${format(String(args.scope))} in project ${format(project)} for ${format(String(args.for))}. ${notice}`;
      const approval = await paths.attendedApproval?.(
        ask(String),
        ask(quoteDisplayText),
      );
      if (!approval || !consumeOwnerApproval(approval, op, input))
        refuse(
          "APPROVAL_REQUIRED",
          "Attended owner approval is required for policy.cool.",
          {
            repair:
              "Run `forge policy cool` in an attended terminal to approve.",
          },
        );
    }
    const warnings: Warning[] = [];
    const device = LocalState.deviceRecords(
      deviceRoot,
      true,
      paths.noteUpgrade,
    );
    const run = async (write: boolean) => {
      const state = await device.acquire(write, signal);
      try {
        signal?.throwIfAborted();
        if (localProject() !== project)
          refuse(
            "INPUT_CONFLICT",
            "The Forge project changed during state open.",
          );
        if (mode === "lock" && !write && !state.value)
          return execute(
            requirePolicy().policyCooldowns(undefined, project),
            args,
            actor,
          );
        if (mode === "lock" && !write) return undefined;
        return execute(
          requirePolicy().policyCooldowns(state.value, project),
          args,
          actor,
        );
      } finally {
        await state.close().catch(() =>
          warnings.push({
            code: "POLICY_STATE_CLOSE_FAILED",
            message: "Could not close Policy device state.",
          }),
        );
      }
    };
    const result =
      mode === "cool"
        ? await run(true)
        : ((await run(false)) ?? (await run(true)));
    return {
      ok: true,
      op,
      status: "OK",
      result: { ...result, notice },
      warnings,
    };
  };

const limit = 1024 * 1024;
function bounded(size: number) {
  if (size > limit)
    refuse(
      "VERIFY_FAILED",
      `JSON input or NDJSON record exceeds ${limit} bytes.`,
    );
}
function decode(bytes: Buffer) {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
async function jsonFile(file: string) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of readFileChunks(file)) {
    size += chunk.length;
    bounded(size);
    parts.push(chunk);
  }
  return decode(Buffer.concat(parts));
}
async function audit(file: string, expectedHead: unknown) {
  const { verifyAuditChain } = requirePolicy();
  let result = verifyAuditChain([]);
  function check(rows: unknown[]) {
    result = verifyAuditChain(rows, result);
    if (!result.valid)
      refuse(
        "VERIFY_FAILED",
        `Entry ${result.firstBrokenSeq}: ${result.reason}`,
      );
  }
  let pending = Buffer.alloc(0);
  let leading = 0;
  let array = false,
    started = false,
    blank = false;
  for await (const chunk of readFileChunks(file)) {
    pending = Buffer.concat([pending, chunk]);
    while (!array) {
      const end = pending.indexOf(10);
      if (end < 0) break;
      bounded(end);
      const line = decode(pending.subarray(0, end)).trim();
      if (!started && line.startsWith("[")) {
        array = true;
        break;
      }
      if (line) {
        if (blank) refuse("VERIFY_FAILED", "Blank audit record.");
        check([JSON.parse(line)]);
        started = true;
      } else if (started) blank = true;
      else leading += end + 1;
      pending = pending.subarray(end + 1);
    }
    bounded(pending.length + (array ? leading : 0));
  }
  const tail = decode(pending).trim();
  if (tail) {
    if (blank) refuse("VERIFY_FAILED", "Blank audit record.");
    if (!started && tail.startsWith("[")) {
      bounded(leading + pending.length);
      const rows: unknown = JSON.parse(tail);
      if (!Array.isArray(rows))
        refuse("VERIFY_FAILED", "Expected an audit array.");
      check(rows);
    } else check([JSON.parse(tail)]);
  }
  if (expectedHead !== undefined && result.headHash !== expectedHead)
    refuse("VERIFY_FAILED", "Audit head does not match the expected head.");
  return result;
}

async function team(text: string, args: Record<string, unknown>) {
  const {
    anchor,
    previousEpoch = 0,
    checkRole,
    checkAction,
    namespace,
    file: _file,
    ...usage
  } = args;
  const pinnedAnchor = JSON.parse(
    await jsonFile(anchor as string),
  ) as TeamPolicyAnchor;
  const policy = verifyTeamPolicy(JSON.parse(text), { pinnedAnchor });
  if (policy.epoch < Number(previousEpoch))
    refuse("POLICY_EPOCH_ROLLBACK", "Epoch rollback.");
  const result = { valid: true, epoch: policy.epoch };
  if (!namespace && Object.keys(usage).length)
    refuse("INPUT_INVALID", "Quota usage requires a namespace.");
  if (!checkAction && !checkRole && !namespace) return result;
  if (!checkAction || !checkRole)
    refuse("INPUT_INVALID", "Supply both role and action.");
  const quota = {
    namespace: namespace as string,
    usedBytes: 0,
    usedRecords: 0,
    dailyWrites: 0,
    deltaBytes: 0,
    deltaRecords: 0,
    ...usage,
  };
  const check = evaluateTeamPolicy(policy, {
    role: checkRole as TeamPolicyRole,
    action: checkAction as string,
    ...(namespace ? { quota } : {}),
  });
  return { ...result, check };
}

const verify: ForegroundHandler = async ({ op, input, context }, target) => {
  const bound = bindContext(target.declaration, context);
  if (!bound.ok) throw new ForgeFailure(bound.error);
  if (validateWithSchema(target.inputSchema, input, "redacted").length)
    refuse("INPUT_INVALID", "Invalid verification arguments.");
  const args = input as Record<string, unknown>;
  try {
    const file = args.file as string;
    const result =
      target.declaredOp === "policy.audit-verify"
        ? await audit(file, args.expectedHead)
        : await team(await jsonFile(file), args);
    return { ok: true, op, status: "OK", result, warnings: [] };
  } catch (error) {
    if (error instanceof ForgeFailure) throw error;
    refuse("VERIFY_FAILED", "Cannot read or parse verification input.");
  }
};

export const foreground: ReadonlyMap<string, ForegroundHandler> = new Map([
  ["policy.team-verify", verify],
  ["policy.audit-verify", verify],
  [
    "policy.cool",
    handler("cool", (store, args, actor) =>
      store.cool(args.scope as string, args.for as string, actor),
    ),
  ],
  ["policy.lock", handler("lock", (store, _args, actor) => store.lock(actor))],
  ["policy.show", handler("show", (store) => store.show())],
]);
