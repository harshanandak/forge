import { isAbsolute, sep } from "node:path";
import { createPrivateExclusive } from "../../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../adapters/store-sqlite/private-files.ts";
import { prepareWindowsDevicePath } from "../../adapters/store-sqlite/windows-device-path.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { validateWithSchema } from "../../contract/schema.ts";
import { bindContext } from "../../contract/context.ts";
import { refuse } from "../../core/trust/index.ts";
import type { Actor, Warning } from "../../generated/types.ts";
import { cloudBinding } from "../cloud-binding.ts";
import { readProjectManifest } from "../project-manifest.ts";
import { LocalState } from "../state.ts";
import type { ForegroundHandler } from "../first-party.ts";
import { boardTokens } from "./auth.ts";

function writeToken(root: string, out: string, bytes: Uint8Array) {
  const path = isAbsolute(out) ? out : root + sep + out;
  if (out.split(process.platform === "win32" ? /[\\/]/ : "/").includes(".."))
    refuse("INPUT_INVALID", "Board token paths cannot contain '..'.");
  if (process.platform !== "win32") return createPrivateExclusive(path, bytes);
  if (!/^[a-z]:[\\/][^:]*$/i.test(path))
    refuse("INPUT_INVALID", "The Board token path must be on a local drive.");
  const security = privateFileGuard(windowsPrivateFiles(), {
    requireOwner: true,
    protectDirectories: false,
  });
  return createPrivateExclusive(path, bytes, {
    holdPrivateParent(parent) {
      const held = prepareWindowsDevicePath(parent, security, true);
      try {
        if (held.missing) refuse("INPUT_INVALID", "Output dir missing.");
        security.directory(held.root);
        return { path: held.root, close: () => held.close() };
      } catch (error) {
        held.close();
        throw error;
      }
    },
    secureDirectory: (path) => security.directory(path, true),
    verifyFile: (path) => security.file(path),
  });
}

const handler =
  (
    execute: (
      tokens: ReturnType<typeof boardTokens>,
      args: Record<string, unknown>,
      actor: Actor,
      root: string,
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
      refuse("INPUT_CONFLICT", "Board context belongs to another project.");
    if (dryRun && target.declaration.effects.length)
      refuse("UNAVAILABLE", "This operation has no dry-run contract");
    if (validateWithSchema(target.inputSchema, input, "redacted").length)
      refuse("INPUT_INVALID", "Invalid Board token arguments.");
    const { actor } = bound.context;
    const args = input as Record<string, unknown>;
    const localProject = () => {
      if (cloudBinding(root, undefined, undefined, stateRoot).kind === "bound")
        refuse("UNAVAILABLE", "Board requires a local Forge project.");
      return readProjectManifest(manifestRoot)?.id;
    };
    const project = localProject();
    if (!project) refuse("CONTEXT_MISSING", "Initialize the Board project.");
    const write = target.declaration.effects.length > 0;
    const warnings: Warning[] = [];
    const device = LocalState.deviceRecords(deviceRoot, true, (warning) =>
      warnings.push(warning),
    );
    const state = await device.acquire(write, signal);
    try {
      signal?.throwIfAborted();
      if (localProject() !== project)
        refuse(
          "INPUT_CONFLICT",
          "The Board project changed during state open.",
        );
      const tokens = boardTokens(state.value, project);
      const result = execute(tokens, args, actor, root);
      if ("durability" in result && result.durability === "unconfirmed")
        console.warn("Token file directory-entry durability is unconfirmed.");
      return { ok: true, op, status: "OK", result, warnings };
    } finally {
      await state.close().catch(() =>
        warnings.push({
          code: "BOARD_STATE_CLOSE_FAILED",
          message: "Could not close Board device state.",
        }),
      );
    }
  };

export const foreground: ReadonlyMap<string, ForegroundHandler> = new Map([
  [
    "board.token-create",
    handler((tokens, args, actor, root) =>
      tokens.create(
        args.name as string,
        args.kind as "person" | "agent",
        actor,
        (bytes) => writeToken(root, args.out as string, bytes),
      ),
    ),
  ],
  ["board.token-list", handler((tokens) => ({ tokens: tokens.list() }))],
  [
    "board.token-revoke",
    handler((tokens, args, actor) => ({
      revoked: tokens.revoke(args.id as string, actor),
    })),
  ],
]);
