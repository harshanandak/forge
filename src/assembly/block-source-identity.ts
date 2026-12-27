import { refuse } from "../core/trust/index.ts";
import type { BlockSource } from "../generated/types.ts";
import { resolveBlock } from "./capture.ts";
import { firstPartyBlocks } from "./first-party.ts";
import { readProjectManifest } from "./project-manifest.ts";

export type SourceIdentity =
  | { readonly kind: "builtin"; readonly id: string }
  | { readonly kind: "package"; readonly name: string }
  | { readonly kind: "folder"; readonly project: string };

export interface SourceContext {
  readonly root: string;
  readonly manifestRoot: string;
}

export function verifiedSource(
  source: BlockSource,
  context: SourceContext,
): SourceIdentity {
  if ("path" in source) {
    const project = readProjectManifest(context.manifestRoot);
    if (!project)
      refuse("UNAVAILABLE", "This project has no identity yet", {
        repair: "Run forge project init, then retry.",
      });
    return { kind: "folder", project: project.id };
  }
  if ("builtin" in source && !Object.hasOwn(firstPartyBlocks, source.builtin))
    refuse("PROVIDER_MISSING", "Built-in block is not registered");
  resolveBlock(context.root, source);
  return "builtin" in source
    ? { kind: "builtin", id: source.builtin }
    : { kind: "package", name: source.package };
}

export function sourceKey(identity: SourceIdentity): string {
  switch (identity.kind) {
    case "builtin":
      return `builtin:${identity.id}`;
    case "package":
      return `package:${identity.name}`;
    case "folder":
      return `folder:${identity.project}`;
  }
}
