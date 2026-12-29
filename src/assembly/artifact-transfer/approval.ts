import { yamlConfigCodec } from "../../adapters/config-yaml/index.ts";
import { nodeConfigFiles } from "../../adapters/fs/index.ts";
import { createConfig } from "../../core/config/index.ts";
import type { StateOwner } from "../../core/state/index.ts";
import { TRUST_NAMESPACE, type TrustRecord } from "../../core/trust/index.ts";
import type { BlockSource } from "../../generated/types.ts";
import { captureOutsideBlock } from "../capture.ts";
import { firstPartyBlocks } from "../first-party.ts";
import { readProjectManifest } from "../project-manifest.ts";
import { projectManifestRoot } from "../providers.ts";
import { selectStateNamespace } from "../state-namespace.ts";
import { LocalState } from "../state.ts";
import type { ArtifactRequest } from "./format.ts";

const SHIPPED = "shipped";
const GRANT_PAGE = 100;

export type Owner = Pick<ArtifactRequest, "namespace" | "project">;
export interface OfferSource {
  readonly root: string;
  readonly block: string;
}
export interface Approval extends OfferSource {
  readonly since: number;
}
export interface RunningBlock {
  readonly root: string;
  readonly block: { readonly digest: string; readonly shipped: boolean };
}
export const offerSource = ({ root, block }: RunningBlock): OfferSource => ({
  root,
  block: block.shipped ? SHIPPED : block.digest,
});

function builtinSource(name: string): BlockSource | undefined {
  const builtin = `forge/${name}`;
  return Object.hasOwn(firstPartyBlocks, builtin) ? { builtin } : undefined;
}

function installed({ namespace, project }: Owner, from: OfferSource): boolean {
  const { root, block } = from;
  if (readProjectManifest(projectManifestRoot(root))?.id !== project)
    return false;
  const { instances } = createConfig({
    files: nodeConfigFiles(root),
    codec: yamlConfigCodec,
    clock: { now: () => Date.now() },
    detect: () => [],
    builtinSource,
  }).show();
  return instances.some(({ enabled, source }) => {
    if (!enabled) return false;
    if ("builtin" in source)
      return block === SHIPPED && source.builtin === namespace;
    if (block === SHIPPED) return false;
    try {
      const captured = captureOutsideBlock(root, source);
      return (
        captured.digest === block &&
        selectStateNamespace(captured, source) === namespace
      );
    } catch {
      return false;
    }
  });
}

function grantedSince(
  trust: StateOwner,
  digest: string,
  effect: string,
  pageSize: number,
): number | undefined {
  let since: number | undefined;
  for (;;) {
    const page = trust.history(TRUST_NAMESPACE, {
      key: digest,
      limit: pageSize,
      ...(since === undefined ? {} : { before: since }),
    });
    for (const { data, revision } of page) {
      const record = data as Partial<TrustRecord> | undefined;
      if (record?.admitted !== true || !record.effects?.includes(effect))
        return since;
      since = revision;
    }
    if (page.length < pageSize) return since;
  }
}

export async function approvedSince(
  deviceRoot: string,
  effect: string,
  owner: Owner,
  from: OfferSource,
  signal: AbortSignal,
  pageSize: number = GRANT_PAGE,
): Promise<number | undefined> {
  if (!installed(owner, from)) return undefined;
  if (from.block === SHIPPED) return 0;
  const state = LocalState.deviceTrust(deviceRoot, "skip");
  try {
    const trust = await state.open(false, signal);
    return trust && grantedSince(trust, from.block, effect, pageSize);
  } finally {
    await state.close();
  }
}
