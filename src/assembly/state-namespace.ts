import { createHash } from "node:crypto";
import type { CapturedBlock } from "../core/catalog/index.ts";
import { digest, refuse } from "../core/trust/index.ts";
import type { BlockSource, StateNamespace } from "../generated/types.ts";
import { validateDigest } from "../generated/validators.ts";
import { readProjectManifest } from "./project-manifest.ts";

const REPORT_ID = "forge/report";
const BUILTIN_REPORT_NAMESPACE = "~builtin/forge-report-v1";

type CapturedIdentity = Pick<CapturedBlock, "digest" | "shipped"> & {
  readonly manifest: Pick<CapturedBlock["manifest"], "id">;
};

export function operationWritesNamespace(
  declaredOp: string,
  effects: readonly string[],
): boolean {
  return effects.includes(`${declaredOp.split(".")[0]}:write`);
}

export function writesProjectState(
  declaredOp: string,
  context: string,
  effects: readonly string[],
): boolean {
  return (
    (context === "project" || context === "leased") &&
    operationWritesNamespace(declaredOp, effects)
  );
}

export function selectStateNamespace(
  block: CapturedIdentity,
  source: BlockSource,
): StateNamespace {
  const id = block.manifest.id;
  if ("builtin" in source) {
    if (source.builtin === REPORT_ID && id === REPORT_ID && block.shipped)
      return BUILTIN_REPORT_NAMESPACE;
    if (source.builtin === REPORT_ID || id === REPORT_ID)
      refuse(
        "PROVIDER_MISSING",
        "Report state binding has inconsistent built-in provenance",
      );
  } else if (id === REPORT_ID) {
    if (!validateDigest(block.digest).ok)
      refuse(
        "PROVIDER_MISSING",
        "Report state binding has an invalid captured digest",
      );
    const hex = block.digest.slice("sha256:".length);
    return `~copy/report/${hex}`;
  }
  return id;
}

export function deviceProjectNamespace(
  namespace: string,
  manifestRoot: string,
): StateNamespace {
  const project = readProjectManifest(manifestRoot);
  if (!project)
    refuse("UNAVAILABLE", "This project has no identity yet", {
      repair: "Run forge project init, then retry.",
    });
  const hex = createHash("sha256")
    .update(JSON.stringify([namespace, project.id]))
    .digest("hex");
  return `~copy/device-project/${hex}`;
}

export function projectNoteScope(
  manifestRoot: string,
  root: string,
  canonicalRoot: string,
): string {
  return digest(
    JSON.stringify([
      deviceProjectNamespace("forge.project-notes@1", manifestRoot),
      root,
      canonicalRoot,
    ]),
  );
}
