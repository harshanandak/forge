import { workFamilyDeclarations } from "./state-families.ts";
export { localEvidenceFamilies } from "./state-families.ts";
export { validateWorkRecord } from "./validation.ts";
export { formatComment } from "./comment.ts";

export function knownWorkFamily(prefix: string): boolean {
  return Object.hasOwn(workFamilyDeclarations, prefix);
}
