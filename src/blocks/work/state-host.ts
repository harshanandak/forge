export {
  validateDeclaredWorkRecord,
  workFamilyDeclarations,
} from "./state-families.ts";
export { default as workConfig } from "./schemas/config.json" with { type: "json" };
export { default as listItemsInput } from "./schemas/ListItemsInput.json" with { type: "json" };
export { default as laneControlOutput } from "./schemas/lane-control.output.json" with { type: "json" };
export type { LaneControlGlobal } from "./lane-control.ts";
import { workFamilyDeclarations } from "./state-families.ts";
export { localEvidenceFamilies } from "./state-families.ts";
export { validateWorkRecord } from "./validation.ts";
export { formatComment } from "./comment.ts";

export function knownWorkFamily(prefix: string): boolean {
  return Object.hasOwn(workFamilyDeclarations, prefix);
}
