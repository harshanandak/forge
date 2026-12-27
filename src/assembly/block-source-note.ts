import { localForgeCommand } from "../adapters/node-runtime/catalog.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { CapturedBlock } from "../core/catalog/index.ts";
import type { StateOwner } from "../core/state/index.ts";
import { refuse } from "../core/trust/index.ts";
import type { Actor, BlockSource, ForgeError } from "../generated/types.ts";
import type { OwnedHandle } from "../ports/lifetime.ts";
import {
  sourceKey,
  verifiedSource,
  type SourceContext,
} from "./block-source-identity.ts";
import { readProjectManifest } from "./project-manifest.ts";
import { selectStateNamespace } from "./state-namespace.ts";

const NOTES = "forge/core-block-sources";
const VERSION = "forge.block-sources/1";
const PROJECT_ONLY =
  /^forge\.(?:project-state|device-project-state|artifact-store)@/;

const NAME_PROJECT = "Run forge project init, then retry.";

export type NoteScope = "project" | "device";
type Block = Pick<CapturedBlock, "digest" | "shipped" | "manifest">;
interface Note {
  readonly sources: readonly string[];
  readonly revision: number;
}
interface Use {
  readonly namespace: string;
  readonly folder: boolean;
  readonly source: string | undefined;
  readonly project: string | undefined;
  readonly key: string | undefined;
}

function describeUse(
  block: Block,
  source: BlockSource,
  scope: NoteScope,
  context: SourceContext,
): Use {
  const project = readProjectManifest(context.manifestRoot)?.id;
  const folder = "path" in source;
  const namespace = selectStateNamespace(block, source);
  const place = scope === "device" ? scope : project;
  return {
    namespace,
    folder,
    project,
    source:
      folder && project === undefined
        ? undefined
        : sourceKey(verifiedSource(source, context)),
    key: place && `${place}:${namespace}`,
  };
}

function readNote(owner: StateOwner | undefined, key: string): Note {
  const stored = owner?.get(NOTES, key);
  if (!stored) return { sources: [], revision: 0 };
  const note = stored.value as {
    schemaVersion?: unknown;
    sources?: unknown;
  } | null;
  const sources = note?.sources;
  if (
    note?.schemaVersion !== VERSION ||
    !Array.isArray(sources) ||
    sources.length === 0 ||
    !sources.every((source) => typeof source === "string")
  )
    refuse(
      "UNAVAILABLE",
      "Forge cannot read its note of which block sources may use these records",
      { repair: "Update Forge, then retry." },
    );
  return { sources, revision: stored.revision };
}

function saveNote(
  owner: StateOwner,
  key: string,
  sources: readonly string[],
  actor: Actor,
  expectRevision: number,
): void {
  const value = { schemaVersion: VERSION, sources };
  owner.put(NOTES, key, value, actor, { expectRevision });
}

function named(source: string | undefined): string {
  if (source === undefined) return "a folder in a project without an identity";
  const at = source.indexOf(":") + 1;
  return source.startsWith("folder:")
    ? `a folder in project ${source.slice(at)}`
    : `package ${source.slice(at)}`;
}
const listed = (sources: readonly string[]) => sources.map(named).join(" and ");

function sourceChanged(
  block: Block,
  use: Use,
  note: Note,
  repair: string,
): ForgeError {
  return {
    code: "BLOCK_SOURCE_CHANGED",
    message: `Records saved as ${block.manifest.id} belong to ${listed(note.sources)}. This block comes from ${named(use.source)}, so it cannot use them.`,
    retry: "never",
    repair,
  };
}

const allowHere = ({ digest }: Block) =>
  `If this block may use them too, run ${localForgeCommand(["block", "admit", digest])} yourself in a terminal.`;

function refusal(
  owner: StateOwner | undefined,
  block: Block,
  use: Use,
): { readonly error?: ForgeError; readonly noted: boolean } {
  if (use.key === undefined) return { noted: false };
  const note = readNote(owner, use.key);
  const noted = note.sources.length > 0;
  if (!noted || (use.source && note.sources.includes(use.source)))
    return { noted };
  const repair = use.source ? allowHere(block) : NAME_PROJECT;
  return { noted, error: sourceChanged(block, use, note, repair) };
}

export async function checkBlockSource(options: {
  readonly block: Block;
  readonly source: BlockSource;
  readonly scope: NoteScope;
  readonly context: SourceContext;
  readonly project?: string | undefined;
  readonly reader: StateOwner | undefined;
  readonly refreshReader: () => StateOwner | "absent";
  readonly claim?:
    | {
        readonly actor: Actor;
        readonly open: () => Promise<OwnedHandle<StateOwner | undefined>>;
      }
    | undefined;
}): Promise<(() => void) | undefined> {
  const { block, source, claim } = options;
  if ("builtin" in source) return undefined;
  const use = describeUse(block, source, options.scope, options.context);
  if (options.project !== undefined && options.project !== use.project)
    refuse(
      "INPUT_CONFLICT",
      "This project's identity changed while the block was running",
      { repair: "Run the command again." },
    );
  const { key, source: from } = use;
  if (claim && (key === undefined || from === undefined))
    refuse("UNAVAILABLE", "This project has no identity yet", {
      repair: NAME_PROJECT,
    });
  const settled = (owner: StateOwner | undefined) => {
    const { error, noted } = refusal(owner, block, use);
    if (error) throw new ForgeFailure(error);
    return noted;
  };
  if (settled(options.reader)) return undefined;
  if (!claim || !key || !from)
    return () => {
      const reader = options.reader ?? options.refreshReader();
      if (reader !== "absent") settled(reader);
    };
  const lease = await claim.open();
  try {
    const owner = lease.value;
    if (!owner) refuse("PROVIDER_MISSING", "The trust store is not writable");
    while (!settled(owner))
      try {
        saveNote(owner, key, [from], claim.actor, 0);
      } catch (error) {
        if (
          !(error instanceof ForgeFailure) ||
          error.error.code !== "REVISION_CONFLICT"
        )
          throw error;
      }
    return undefined;
  } finally {
    await lease.close();
  }
}

export function checkPeerSource(
  owner: StateOwner | undefined,
  block: Block,
  source: BlockSource,
  context: SourceContext,
  peer: string | undefined,
): void {
  if ("builtin" in source || peer === undefined) return;
  const use = describeUse(block, source, "device", context);
  const note = readNote(owner, `${peer}:${use.namespace}`);
  if (
    note.sources.length === 0 ||
    (use.source !== undefined && note.sources.includes(use.source)) ||
    (use.folder && note.sources.some((from) => from.startsWith("folder:")))
  )
    return;
  const repair =
    "From that project, add this block and run forge block admit for it yourself in a terminal.";
  throw new ForgeFailure(sourceChanged(block, use, note, repair));
}

export function storedScopes({ manifest }: Block): NoteScope[] {
  const slots = (manifest.requires ?? []).map((slot) => slot.interface);
  const contexts = Object.values(manifest.operations).map((op) => op.context);
  const own = slots.some((name) => name.startsWith("forge.state@"));
  const inProject = contexts.some((at) => at === "project" || at === "leased");
  return [
    ...(slots.some((name) => PROJECT_ONLY.test(name)) || (own && inProject)
      ? (["project"] as const)
      : []),
    ...(own && contexts.includes("device") ? (["device"] as const) : []),
  ];
}

export function sourceConflict(
  owner: StateOwner | undefined,
  block: Block,
  source: BlockSource,
  context: SourceContext,
): ForgeError | undefined {
  if ("builtin" in source) return undefined;
  for (const scope of storedScopes(block)) {
    const use = describeUse(block, source, scope, context);
    const { error } = refusal(owner, block, use);
    if (error) return error;
  }
  return undefined;
}

export interface SourceApproval {
  readonly conflict: string | undefined;
  readonly text: string;
  save(owner: StateOwner, actor: Actor): void;
}

export async function planSourceApproval(
  owner: StateOwner | undefined,
  blocks: readonly (readonly [Block, BlockSource])[],
  context: SourceContext,
  countRecords: (
    scope: NoteScope,
    namespace: string,
  ) => Promise<number | undefined>,
): Promise<SourceApproval> {
  const plans = new Map<string, { note: Note; sources: string[] }>();
  const texts = new Set<string>();
  let conflict: string | undefined;
  for (const [block, source] of blocks) {
    if ("builtin" in source) continue;
    for (const scope of storedScopes(block)) {
      const use = describeUse(block, source, scope, context);
      const where = scope === "device" ? "on this device" : "in this project";
      const id = block.manifest.id;
      if (use.key === undefined || use.source === undefined) {
        const can = refusal(owner, block, use).error
          ? "cannot use"
          : "can read but not save";
        texts.add(
          `This project has no identity yet, so ${id} ${can} records ${where} until you run forge project init.`,
        );
        continue;
      }
      let plan = plans.get(use.key);
      if (!plan) {
        const note = readNote(owner, use.key);
        plan = { note, sources: [...note.sources] };
        plans.set(use.key, plan);
        const count = note.revision
          ? 0
          : await countRecords(scope, use.namespace);
        if (count === undefined)
          texts.add(
            `Forge could not check for records of ${id} saved before it tracked sources ${where}. This block gets any there are.`,
          );
        else if (count > 0)
          texts.add(
            `${id} has ${count} record${count === 1 ? "" : "s"} saved before Forge tracked sources ${where}. This block gets them.`,
          );
      }
      if (plan.sources.includes(use.source)) continue;
      if (plan.sources.length > 0) {
        conflict = `Records saved as ${id} ${where} belong to ${listed(plan.sources)}. This block comes from ${named(use.source)}.`;
        texts.add(
          `${conflict} If you approve, this block gets what the other source saved, and both can use it.`,
        );
      }
      plan.sources.push(use.source);
    }
  }
  return {
    conflict,
    text: [...texts].map((text) => ` ${text}`).join(""),
    save(writer, actor) {
      for (const [key, { note, sources }] of plans)
        if (sources.length > note.sources.length)
          saveNote(writer, key, sources, actor, note.revision);
    },
  };
}
