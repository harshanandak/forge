import { isAbsolute, sep } from "node:path";
import { createPrivateExclusive } from "../../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../adapters/store-sqlite/private-files.ts";
import { prepareWindowsDevicePath } from "../../adapters/store-sqlite/windows-device-path.ts";
import type { McpCandidate } from "../../contract/mcp.ts";
import { refuse } from "../../core/trust/index.ts";
import type { Actor } from "../../generated/types.ts";
import { cloudBinding } from "../cloud-binding.ts";
import {
  PROJECT_ID_PATTERN,
  readProjectManifest,
} from "../project-manifest.ts";
import type { LocalState } from "../state.ts";

const name = { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$" };
const kind = { type: "string", enum: ["person", "agent"] };
const id = { type: "string", pattern: PROJECT_ID_PATTERN.source };
const out = {
  type: "string",
  minLength: 1,
  description: "New file in an owner-only directory.",
};
const metadata = {
  id,
  name,
  kind,
  principal: { type: "string" },
  expiresAt: { type: "string" },
  revoked: { type: "boolean" },
};
const schema = (properties: Record<string, object>) => ({
  type: "object" as const,
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

export const boardTokenCommands: readonly McpCandidate[] = [
  {
    verb: "create",
    input: schema({ name, kind, out }),
    output: schema(metadata),
    summary: "Create a Board token and write it to a new private file.",
    example: { name: "builder", kind: "agent", out: "board.token" },
  },
  {
    verb: "revoke",
    input: schema({ id }),
    output: schema({ revoked: { type: "boolean" } }),
    summary: "Revoke a Board token by ID in this project.",
    example: { id: "f0123e89-fd3f-414c-bffa-2f5f1b2b11c4" },
  },
  {
    verb: "list",
    input: schema({}),
    output: schema({ tokens: { type: "array", items: schema(metadata) } }),
    summary: "List Board token metadata for this project.",
  },
].map(({ verb, input, output, summary, example }) => ({
  op: `board.token-${verb}`,
  admitted: true,
  declaration: {
    input: `token-${verb}.input.json`,
    output: `token-${verb}.output.json`,
    context: "project",
    effects: verb === "list" ? [] : ["state:write"],
    callers: ["human"],
    stability: "experimental",
    idempotent: verb !== "create",
  },
  docs: {
    title: `${verb} Board tokens`,
    summary,
    ...(example ? { examples: [{ input: example }] } : {}),
  },
  inputSchema: input,
  outputSchema: output,
}));

function writeToken(root: string, out: string, bytes: Uint8Array) {
  const path = isAbsolute(out) ? out : root + sep + out;
  if (out.split(process.platform === "win32" ? /[\\/]/ : "/").includes(".."))
    refuse("INPUT_INVALID", "Board token paths cannot contain '..'.");
  if (process.platform !== "win32") return createPrivateExclusive(path, bytes);

  if (!/^[a-z]:[\\/][^:]*$/i.test(path))
    refuse("INPUT_INVALID", "The Board token path must be on a local drive.");
  const security = privateFileGuard(windowsPrivateFiles(), {
    requireOwner: true,
    protectDirectories: false,
  });
  return createPrivateExclusive(path, bytes, {
    holdPrivateParent(parent) {
      const held = prepareWindowsDevicePath(parent, security, true);
      try {
        if (held.missing)
          refuse("INPUT_INVALID", "Output directory is missing.");
        security.directory(held.root);
        return { path: held.root, close: () => held.close() };
      } catch (error) {
        held.close();
        throw error;
      }
    },
    secureDirectory: (path) => security.directory(path, true),
    verifyFile: (path) => security.file(path),
  });
}

export async function runBoardTokenCommand(
  op: string,
  input: Record<string, unknown>,
  actor: Actor,
  paths: { root: string; stateRoot: string; manifestRoot: string },
  device: LocalState,
  signal?: AbortSignal,
): Promise<object> {
  const { root, stateRoot, manifestRoot } = paths;
  const requireLocal = () => {
    if (cloudBinding(root, undefined, undefined, stateRoot).kind === "bound")
      refuse("UNAVAILABLE", "Board requires a local Forge project.");
  };
  requireLocal();
  const project = readProjectManifest(manifestRoot);
  if (!project)
    refuse(
      "CONTEXT_MISSING",
      "Initialize this Forge project before managing Board tokens.",
    );
  const { boardTokens } = await import("./auth.ts");
  const write = op !== "board.token-list";
  const state = await device.acquire(write, signal);
  try {
    signal?.throwIfAborted();
    requireLocal();
    if (readProjectManifest(manifestRoot)?.id !== project.id)
      refuse(
        "INPUT_CONFLICT",
        "The Board project changed while opening device state.",
      );
    const tokens = boardTokens(state.value, project.id);
    if (op === "board.token-create")
      return tokens.create(
        input.name as string,
        input.kind as "person" | "agent",
        actor,
        (bytes) => writeToken(root, input.out as string, bytes),
      );
    if (write) return { revoked: tokens.revoke(input.id as string, actor) };
    return { tokens: tokens.list() };
  } finally {
    await state.close();
  }
}
