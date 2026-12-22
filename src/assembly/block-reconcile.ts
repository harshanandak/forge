import { isAbsolute, relative, resolve, sep } from "node:path";
import { realpath } from "../adapters/fs/index.ts";
import { localForgeCommand } from "../adapters/node-runtime/catalog.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { renamedOperation } from "../contract/mcp.ts";
import type { CapturedBlock } from "../core/catalog/index.ts";
import type { TrustRecord, TrustStore } from "../core/trust/index.ts";
import type { BlockInstance, BlockSource } from "../generated/types.ts";
import type { UnavailableBlock } from "./index.ts";

export type ReconcileStatus =
  | "ready"
  | "source_missing"
  | "invalid"
  | "admission_required"
  | "grants_required";

export interface ReconcileBlockResult {
  readonly instance: string;
  readonly blockId?: string;
  readonly source: { readonly path: string } | { readonly package: string };
  readonly digest?: string;
  readonly status: ReconcileStatus;
  readonly missingEffects: readonly string[];
  readonly next: readonly string[];
  readonly reason?: string;
  readonly cloudBlockedOperations?: readonly string[];
}

export interface ReconcileResult {
  readonly ready: boolean;
  readonly cloudBound: boolean;
  readonly blocks: readonly ReconcileBlockResult[];
}

export interface ReconcileInput {
  readonly root: string;
  readonly deviceRoot: string;
  readonly blocks: Readonly<Record<string, BlockInstance>>;
  readonly captured: ReadonlyMap<string, CapturedBlock>;
  readonly unavailable: readonly UnavailableBlock[];
  readonly trust: TrustStore;
  readonly readTrust: (digest: string) => TrustRecord | undefined;
  readonly cloudBound: boolean;
}

const OUTSIDE_PROJECT = "[outside project]";
const ABSOLUTE_PATH_PATTERN =
  /(?:[A-Za-z]:[\\/][^\s"'`<>|*?]*|\/(?:[^\s"'`<>|*?/]+\/)+[^\s"'`<>|*?]*)/g;

function normalizeSlashes(value: string): string {
  return value.replaceAll("\\", "/");
}

interface RootSpelling {
  readonly text: string;
  readonly label: "." | "[device]";
}

function safeRealpath(path: string): string {
  try {
    return realpath(path);
  } catch {
    return resolve(path);
  }
}

function rootSpellings(
  root: string,
  deviceRoot: string,
): readonly RootSpelling[] {
  const seen = new Map<string, "." | "[device]">();
  const add = (value: string, label: "." | "[device]") => {
    const trimmed = value.replace(/[\\/]+$/, "");
    if (!trimmed) return;
    seen.set(trimmed, label);
    seen.set(normalizeSlashes(trimmed), label);
  };
  add(root, ".");
  add(deviceRoot, "[device]");
  add(safeRealpath(root), ".");
  add(safeRealpath(deviceRoot), "[device]");
  return [...seen.entries()]
    .map(([text, label]) => ({ text, label }))
    .sort((a, b) => b.text.length - a.text.length);
}

function scrubText(
  text: string,
  root: string,
  spellings: readonly RootSpelling[],
): string {
  let out = text;
  for (const { text: spelling, label } of spellings) {
    out = out.replaceAll(spelling, label);
  }
  const realRoot = safeRealpath(root);
  return out.replace(ABSOLUTE_PATH_PATTERN, (match) => {
    const rel = relative(realRoot, resolve(match));
    if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
      return `./${normalizeSlashes(rel)}`;
    return OUTSIDE_PROJECT;
  });
}

function relativeSource(
  root: string,
  source: Exclude<BlockSource, { readonly builtin: string }>,
): { readonly path: string } | { readonly package: string } {
  if ("package" in source) return { package: source.package };
  const raw = source.path;
  if (!isAbsolute(raw)) return { path: normalizeSlashes(raw) };
  const rel = relative(safeRealpath(root), safeRealpath(raw));
  if (rel === "" || rel === ".") return { path: "." };
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    return { path: OUTSIDE_PROJECT };
  return { path: `./${normalizeSlashes(rel)}` };
}

function cloudBlockedOperations(
  block: CapturedBlock,
  instance: BlockInstance,
): readonly string[] {
  const blocked: string[] = [];
  for (const [declaredOp, declaration] of Object.entries(
    block.manifest.operations,
  )) {
    const writesProject =
      (declaration.context === "project" || declaration.context === "leased") &&
      declaration.effects.some((effect) => effect.endsWith(":write"));
    if (writesProject)
      blocked.push(renamedOperation(declaredOp, instance.rename));
  }
  return blocked.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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
  const spellings = rootSpellings(input.root, input.deviceRoot);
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
      const status: ReconcileStatus = !admitted
        ? "admission_required"
        : missingEffects.length > 0
          ? "grants_required"
          : "ready";
      const next: string[] = [];
      if (!admitted)
        next.push(localForgeCommand(["block", "admit", captured.digest]));
      if (missingEffects.length > 0)
        next.push(
          localForgeCommand([
            "config",
            "grant",
            "--digest",
            captured.digest,
            "--effects",
            JSON.stringify(missingEffects),
          ]),
        );
      const blocked = input.cloudBound
        ? cloudBlockedOperations(captured, instance)
        : undefined;
      blocks.push({
        instance: name,
        blockId: captured.manifest.id,
        source,
        digest: captured.digest,
        status,
        missingEffects,
        next,
        ...(blocked && blocked.length > 0
          ? { cloudBlockedOperations: blocked }
          : {}),
      });
      continue;
    }
    const unavailable = unavailableByName.get(name);
    if (unavailable === undefined) continue;
    const status: ReconcileStatus =
      unavailable.error.code === "PROVIDER_MISSING"
        ? "source_missing"
        : "invalid";
    const next =
      status === "invalid" &&
      "path" in source &&
      source.path !== OUTSIDE_PROJECT
        ? [localForgeCommand(["block", "check", source.path])]
        : [];
    blocks.push({
      instance: name,
      source,
      status,
      missingEffects: [],
      next,
      reason: scrubText(unavailable.reason, input.root, spellings),
    });
  }
  return {
    ready: blocks.every((block) => block.status === "ready"),
    cloudBound: input.cloudBound,
    blocks,
  };
}
