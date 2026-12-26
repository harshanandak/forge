import { parseCooldownDurationMs } from "../../blocks/policy/cooldown.ts";
import { policyCooldowns } from "../../blocks/policy/store.ts";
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
      store: ReturnType<typeof policyCooldowns>,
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
      parseCooldownDurationMs(args.for as string);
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
          return execute(policyCooldowns(undefined, project), args, actor);
        if (mode === "lock" && !write) return undefined;
        return execute(policyCooldowns(state.value, project), args, actor);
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

export const foreground: ReadonlyMap<string, ForegroundHandler> = new Map([
  [
    "policy.cool",
    handler("cool", (store, args, actor) =>
      store.cool(args.scope as string, args.for as string, actor),
    ),
  ],
  ["policy.lock", handler("lock", (store, _args, actor) => store.lock(actor))],
  ["policy.show", handler("show", (store) => store.show())],
]);
