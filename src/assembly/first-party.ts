import type { McpCandidate } from "../contract/mcp.ts";
import type { OpenBlockTrust } from "./agent-config/listed-blocks.ts";
import type { OwnerApproval } from "../core/trust/index.ts";
import type {
  InvocationRequest,
  ResultEnvelope,
  Warning,
} from "../generated/types.ts";

/**
 * Shipped blocks are opt-in sources; registration never enables one. Once enabled they run
 * without admission or grants: installing the package is the trust step. A path or package
 * copy of the same bytes, or with the same id, still needs human admission.
 */
export const firstPartyBlocks: Readonly<Record<string, URL>> = {
  "forge/accounts": new URL("../blocks/accounts/", import.meta.url),
  "forge/agent": new URL("../blocks/agent/", import.meta.url),
  "forge/agent-config": new URL("../blocks/agent-config/", import.meta.url),
  "forge/board": new URL("../blocks/board/", import.meta.url),
  "forge/check": new URL("../blocks/check/", import.meta.url),
  "forge/cloud": new URL("../blocks/cloud/", import.meta.url),
  "forge/memory": new URL("../blocks/memory/", import.meta.url),
  "forge/mesh": new URL("../blocks/mesh/", import.meta.url),
  "forge/policy": new URL("../blocks/policy/", import.meta.url),
  ...(import.meta.url.endsWith(".ts")
    ? {}
    : { "forge/report": new URL("../blocks/report/", import.meta.url) }),
  "forge/serve": new URL("../blocks/serve/", import.meta.url),
  "forge/work": new URL("../blocks/work/", import.meta.url),
};

// Source runs from <root>/src, the built package from <root>/dist/src; templates ship at <root>/templates.
const packageRoot = new URL(
  import.meta.url.endsWith(".ts") ? "../../" : "../../../",
  import.meta.url,
);

/** Shipped templates, by the name a user imports them with; importing is always explicit. */
export const firstPartyTemplates: Readonly<Record<string, URL>> = {
  delivery: new URL("templates/delivery/", packageRoot),
};

export type ForegroundHandler = (
  request: InvocationRequest,
  target: McpCandidate,
  paths: {
    root: string;
    stateRoot: string;
    manifestRoot: string;
    deviceRoot: string;
    noteUpgrade?: (warning: Warning) => void;
    openBlockTrust?: OpenBlockTrust | undefined;
    attendedApproval?: (
      ask: string,
      displayAsk?: string,
    ) => Promise<OwnerApproval | undefined>;
  },
  signal?: AbortSignal,
) => Promise<ResultEnvelope>;

export const foregroundBlocks: ReadonlyMap<
  string,
  () => Promise<ReadonlyMap<string, ForegroundHandler>>
> = new Map([
  [
    "forge/agent-config",
    async () => (await import("./agent-config/commands.ts")).foreground,
  ],
  [
    "forge/board",
    async () => (await import("./board/token-commands.ts")).foreground,
  ],
  ["forge/mesh", async () => (await import("./mesh-commands.ts")).foreground],
  [
    "forge/policy",
    async () => (await import("./policy/commands.ts")).foreground,
  ],
  ["forge/serve", async () => (await import("./serve/commands.ts")).foreground],
]);
