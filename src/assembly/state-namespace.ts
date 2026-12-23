import type { CapturedBlock } from "../core/catalog/index.ts";
import { refuse } from "../core/trust/index.ts";
import type { BlockSource, StateNamespace } from "../generated/types.ts";
import { validateDigest } from "../generated/validators.ts";

const REPORT_ID = "forge/report";
const BUILTIN_REPORT_NAMESPACE = "~builtin/forge-report-v1";

type CapturedIdentity = Pick<CapturedBlock, "digest" | "shipped"> & {
  readonly manifest: Pick<CapturedBlock["manifest"], "id">;
};

export function operationWritesNamespace(
  declaredOp: string,
  effects: readonly string[],
): boolean {
  const noun = declaredOp.split(".")[0];
  return (
    noun !== undefined && noun.length > 0 && effects.includes(`${noun}:write`)
  );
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
