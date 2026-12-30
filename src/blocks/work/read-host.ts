import workConfig from "./schemas/config.json" with { type: "json" };
import { validateWithSchema } from "../../contract/schema.ts";
import type { GeneratedFileRule } from "./file-overlap.ts";
export type { GeneratedFileRule };
export { resolveFileOverlap } from "./file-overlap.ts";
export { normalizeFileDeclarations } from "./file-declarations.ts";
export * as context from "./context-docs/index.ts";
export { PREFLIGHT_MAX_BYTES } from "./project-preflight.ts";
export { computeSnapshotRev } from "./project-preflight-rev.ts";

export function generatedFileRules(
  generatedFiles: unknown,
): GeneratedFileRule[] {
  const rules = workConfig.properties.generatedFiles;
  if (validateWithSchema(rules, generatedFiles).length > 0)
    throw new Error("Invalid generated file policy");
  return generatedFiles as GeneratedFileRule[];
}

import { packProjectPreflight } from "./project-preflight.ts";
import { preflightRows } from "./project-preflight-rows.ts";
export type { PreflightPacket } from "./project-preflight.ts";

export function localPreflight(
  project: string,
  incarnation: string,
  rows: Parameters<typeof preflightRows>[0],
): ReturnType<typeof packProjectPreflight> {
  const { decisions, docDrift, notes, priorities } = preflightRows(rows);
  return packProjectPreflight({
    project,
    incarnation,
    visibility: "local",
    decisions,
    notes,
    priorities,
    doc_drift: docDrift,
    mandatoryRules: [],
  });
}
