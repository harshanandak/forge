import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { realpath } from "../adapters/fs/index.ts";
import { localForgeCommand } from "../adapters/node-runtime/catalog.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { renamedOperation } from "../contract/mcp.ts";
import { redactDiagnosticPaths } from "../contract/rooted-paths.ts";
import type { CapturedBlock } from "../core/catalog/index.ts";
import type { TrustRecord, TrustStore } from "../core/trust/index.ts";
import type { BlockInstance, BlockSource } from "../generated/types.ts";
import { isPackageName } from "./capture.ts";
import type { UnavailableBlock } from "./index.ts";
import { selectStateNamespace, writesProjectState } from "./state-namespace.ts";

export type ReconcileStatus =
  | "ready"
  | "source_missing"
  | "invalid"
  | "admission_required"
  | "grants_required"
  | "cloud_unsupported";

const CLOUD_UNSUPPORTED_PROJECT_STATE_REASON =
  "This block saves project state, which cloud-bound projects do not support yet. Granting effects does not fix this.";
const STATE_INTERFACE = /^forge\.(?:project-)?state@/;

export interface ReconcileBlockResult {
  readonly instance: string;
  readonly blockId?: string;
  readonly source: { readonly path: string } | { readonly package: string };
  readonly digest?: string;
  readonly status: ReconcileStatus;
  readonly missingEffects: readonly string[];
  readonly next: readonly string[];
  readonly reason?: string;
  readonly storageApproved?: boolean;
  readonly cloudBlockedOperations?: readonly string[];
}

export interface ReconcileResult {
  readonly ready: boolean;
  readonly cloudBound: boolean;
  readonly blocks: readonly ReconcileBlockResult[];
}

export interface ReconcileInput {
  readonly root: string;
  readonly blocks: Readonly<Record<string, BlockInstance>>;
  readonly captured: ReadonlyMap<string, CapturedBlock>;
  readonly unavailable: readonly UnavailableBlock[];
  readonly sourceMissing: (source: BlockSource) => boolean;
  readonly trust: TrustStore;
  readonly readTrust: (digest: string) => TrustRecord | undefined;
  readonly cloudBound: boolean;
  readonly storageApproved: (namespace: string) => boolean;
}

const OUTSIDE_PROJECT = "[outside project]";
const INVALID_PACKAGE = "[invalid package name]";

function normalizeSlashes(value: string): string {
  return value.replaceAll("\\", "/");
}

function safeRealpath(path: string): string {
  try {
    return realpath(path);
  } catch {
    return resolve(path);
  }
}

function relativeSource(
  root: string,
  source: Exclude<BlockSource, { readonly builtin: string }>,
): { readonly path: string } | { readonly package: string } {
  if ("package" in source)
    return {
      package: isPackageName(source.package) ? source.package : INVALID_PACKAGE,
    };
  const raw = source.path;
  if (!isAbsolute(raw))
    return {
      path: win32.isAbsolute(raw) ? OUTSIDE_PROJECT : normalizeSlashes(raw),
    };
  const rel = relative(safeRealpath(root), safeRealpath(raw));
  if (rel === "" || rel === ".") return { path: "." };
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    return { path: OUTSIDE_PROJECT };
  return { path: `./${normalizeSlashes(rel)}` };
}

function cloudBlockedOperations({ manifest }: CapturedBlock): string[] {
  if (!manifest.requires?.some((slot) => STATE_INTERFACE.test(slot.interface)))
    return [];
  return Object.entries(manifest.operations)
    .filter(([declaredOp, { context, effects }]) =>
      writesProjectState(declaredOp, context, effects),
    )
    .map(([declaredOp]) => declaredOp);
}

function declaredEffects(block: CapturedBlock): readonly string[] {
  const effects = new Set<string>();
  for (const operation of Object.values(block.manifest.operations)) {
    for (const effect of operation.effects) effects.add(effect);
  }
  return [...effects].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof ForgeFailure && error.error.code === code;
}

export function reconcileBlocks(input: ReconcileInput): ReconcileResult {
  const unavailableByName = new Map(
    input.unavailable.map((item) => [item.name, item] as const),
  );
  const names = Object.keys(input.blocks).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const blocks: ReconcileBlockResult[] = [];
  for (const name of names) {
    const instance = input.blocks[name]!;
    if (instance.enabled === false) continue;
    if ("builtin" in instance.source) continue;
    const source = relativeSource(input.root, instance.source);
    const captured = input.captured.get(name);
    if (captured !== undefined) {
      const effects = declaredEffects(captured);
      let admitted = false;
      try {
        input.trust.check(captured.digest, []);
        admitted = true;
      } catch (error) {
        if (!isCode(error, "ADMISSION_REQUIRED")) throw error;
      }
      const missingEffects: string[] = [];
      if (admitted) {
        for (const effect of effects) {
          try {
            input.trust.check(captured.digest, [effect]);
          } catch (error) {
            if (!isCode(error, "GRANT_REQUIRED")) throw error;
            missingEffects.push(effect);
          }
        }
      } else {
        const granted = new Set(
          input.readTrust(captured.digest)?.effects ?? [],
        );
        for (const effect of effects) {
          if (!granted.has(effect)) missingEffects.push(effect);
        }
      }
      const blocked = input.cloudBound ? cloudBlockedOperations(captured) : [];
      const usable = new Set(
        Object.entries(captured.manifest.operations)
          .filter(([declaredOp]) => !blocked.includes(declaredOp))
          .flatMap(([, operation]) => operation.effects),
      );
      const grantable = missingEffects.filter((effect) => usable.has(effect));
      const status: ReconcileStatus = !admitted
        ? "admission_required"
        : grantable.length > 0
          ? "grants_required"
          : blocked.length > 0
            ? "cloud_unsupported"
            : "ready";
      const next: string[] = [];
      if (!admitted)
        next.push(localForgeCommand(["block", "admit", captured.digest]));
      if (grantable.length > 0)
        next.push(
          localForgeCommand([
            "config",
            "grant",
            "--digest",
            captured.digest,
            "--effects",
            JSON.stringify(grantable),
          ]),
        );
      blocks.push({
        instance: name,
        blockId: captured.manifest.id,
        source,
        digest: captured.digest,
        status,
        missingEffects,
        next,
        ...(captured.manifest.distribution?.state?.scope === "project" && {
          storageApproved: input.storageApproved(
            selectStateNamespace(captured, instance.source),
          ),
        }),
        ...(blocked.length > 0
          ? {
              reason: CLOUD_UNSUPPORTED_PROJECT_STATE_REASON,
              cloudBlockedOperations: blocked
                .map((op) => renamedOperation(op, instance.rename))
                .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
            }
          : {}),
      });
      continue;
    }
    const unavailable = unavailableByName.get(name);
    if (unavailable === undefined) continue;
    const status: ReconcileStatus = input.sourceMissing(instance.source)
      ? "source_missing"
      : "invalid";
    const next =
      status === "invalid" &&
      "path" in source &&
      source.path !== OUTSIDE_PROJECT
        ? [
            localForgeCommand([
              "block",
              "check",
              source.path.startsWith(".") ? source.path : `./${source.path}`,
            ]),
          ]
        : [];
    blocks.push({
      instance: name,
      source,
      status,
      missingEffects: [],
      next,
      reason: redactDiagnosticPaths(unavailable.reason),
    });
  }
  return {
    ready: blocks.every((block) => block.status === "ready"),
    cloudBound: input.cloudBound,
    blocks,
  };
}
