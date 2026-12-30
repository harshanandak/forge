import { MANIFEST_PATH, type AgentConfigManifest } from "./index.ts";
import { PIN_PATH } from "./source.ts";
export {
  type ListedBlock,
  compileBundle,
  MANIFEST_PATH,
  type AgentConfigManifest,
} from "./index.ts";
const CONFIGURATION = {
  folders: [
    "hooks",
    "instructions",
    "mcp",
    "routing",
    "secrets",
    "skills",
    "workflows",
  ],
  files: [MANIFEST_PATH, PIN_PATH],
};
export const configurationFor = (
  ...manifests: readonly AgentConfigManifest[]
): { folders: string[]; files: string[] } => ({
  folders: CONFIGURATION.folders,
  files: [
    ...CONFIGURATION.files,
    ...new Set(manifests.flatMap(({ profile }) => profile.blocks ?? [])),
  ],
});
