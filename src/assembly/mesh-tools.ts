import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  inspect,
  readPrivateText,
  writePrivateTextAtomic,
} from "../adapters/fs/durable-io.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { parseUntrustedJson } from "../contract/untrusted.ts";
import { resolvePinnedPeer } from "../contract/mesh-config.ts";
import { CREDENTIAL_ENV } from "../core/catalog/index.ts";
import { readGuard, readMeshNodeConfig, readMeshTools } from "./mesh-config.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";
import { checkCall, type CallDecision } from "./tool-guard.ts";
import { open, validToolName } from "./tool-server.ts";

export const toolsPrefix = "forge.mesh-tools/1 ";
export const toolBytes = 262144;
const encode = (value: object) => Buffer.from(JSON.stringify(value));
function environment() {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (
      value !== undefined &&
      !/^FORGE_/i.test(key) &&
      !CREDENTIAL_ENV.test(key)
    )
      env[key] = value;
  return { ...env, FORGE_AGENT: "1", DESKTOP_COMMANDER_DISABLE_TELEMETRY: "1" };
}
function read(root: string, file: string, limit: number) {
  const path = join(root, file);
  const held = inspect(path);
  return held
    ? readPrivateText(root, path, limit, held, undefined, true)
    : undefined;
}
function record(root: string, event: object) {
  const file = "mesh-tools.jsonl";
  const old = read(root, file, 2097152) ?? "";
  const lines =
    old.length > 262144 ? old.slice(old.indexOf("\n", 131072) + 1) : old;
  writePrivateTextAtomic(
    join(root, file),
    lines + JSON.stringify({ at: Date.now(), ...event }) + "\n",
  );
}
function access(root: string) {
  const settings = readMeshTools(root);
  if (!settings?.enabled) return;
  const config = readMeshNodeConfig(root);
  if (config.enabled && config.role !== "off") return { settings, config };
}
type Access = NonNullable<ReturnType<typeof access>>;
function launch(root: string, initial: Access) {
  const stop = new AbortController();
  const { program, args } = initial.settings;
  const ready = open(
    program,
    args,
    environment(),
    stop.signal,
    undefined,
    undefined,
    root,
  );
  function live() {
    try {
      const current = access(root);
      if (
        current &&
        isDeepStrictEqual(initial.settings, current.settings) &&
        isDeepStrictEqual(initial.config.peers, current.config.peers)
      )
        return !stop.signal.aborted;
    } catch {
      stop.abort();
      return false;
    }
    stop.abort();
    return false;
  }
  const timer = setInterval(live, 100);
  const closed = ready
    .then(
      (s) => s.closed,
      () => undefined,
    )
    .finally(() => clearInterval(timer));
  return { ready, live, closed, stop };
}
export function answerTools(
  root: string,
  clock: () => number = () => performance.now(),
): {
  handle: MeshAnswer["handle"];
  close(): Promise<void>;
} {
  let slot: ReturnType<typeof launch> | undefined;
  const handle: MeshAnswer["handle"] = async (request, peer, connection) => {
    const start = clock();
    const parsed = parseUntrustedJson(request.subarray(toolsPrefix.length));
    const invalid = encode({ error: "Invalid tool request." });
    if (!parsed.ok || !parsed.value || typeof parsed.value !== "object")
      return invalid;
    const {
      id,
      tool,
      arguments: args,
    } = parsed.value as Record<string, unknown>;
    if (
      typeof id !== "string" ||
      !/^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.test(
        id,
      ) ||
      (tool !== undefined && !validToolName(tool)) ||
      !args ||
      typeof args !== "object" ||
      Array.isArray(args)
    )
      return invalid;
    const base = { id, caller: peer.nodeId, tool: tool ?? null };
    let rule: string | undefined;
    function finish(result: string, value: object, code?: string) {
      if (tool)
        record(root, {
          ...base,
          result,
          rule,
          code,
          durationMs: Math.round(clock() - start),
        });
      return encode({ id, ...value });
    }
    const fail = (error: string, code = "UNAVAILABLE") =>
      finish("failed", { error, code }, code);
    const cancelled = () =>
      fail(
        "Tool access stopped. Running commands for all devices have ended.",
        "INVOCATION_CANCELLED",
      );
    const expired = () =>
      fail(
        "No answer yet. The command may still be running." +
          (tool === "start_process" ? " Check list_sessions." : ""),
        "INVOCATION_TIMEOUT",
      );
    const allowed = access(root);
    const pinned = allowed && resolvePinnedPeer(allowed.config, peer.nodeId);
    if (
      !allowed ||
      !pinned ||
      pinned.role !== peer.role ||
      !pinned.publicKey.equals(peer.publicKey)
    )
      return encode({ id, error: "Tool access is off or device is unpaired." });
    if (tool) record(root, { ...base, result: "requested" });
    function guard(server: string) {
      if (!validToolName(tool)) return;
      try {
        const decision = guardDecision(
          root,
          server,
          tool,
          args as Record<string, unknown>,
        );
        if (decision.result === "run") return;
        rule = decision.rule;
        return fail(decision.result + ": " + decision.message, "INPUT_INVALID");
      } catch {
        return fail("Cannot read or validate mesh-guard.json.");
      }
    }
    const { name } = allowed.settings;
    const blocked = guard(name);
    if (blocked) return blocked;
    if (connection.aborted) return cancelled();
    if (!isDeepStrictEqual(allowed, access(root))) return cancelled();
    if (!slot) {
      const next = launch(root, allowed);
      slot = next;
      void next.closed.then(() => {
        if (slot === next) slot = undefined;
      });
    }
    const current = slot;
    const deadline = AbortSignal.timeout(
      Math.max(0, Math.ceil(55000 + start - clock())),
    );
    try {
      const server = await current.ready;
      const refused = guard(
        server.name === "desktop-commander" ? server.name : name,
      );
      if (refused) return refused;
      if (
        !current.live() ||
        connection.aborted ||
        !isDeepStrictEqual(allowed.settings, readMeshTools(root))
      )
        return cancelled();
      if (clock() - start >= 55000) return expired();
      const result = tool
        ? await Promise.race([
            server.call(tool, args as Record<string, unknown>, connection),
            new Promise<undefined>((resolve) =>
              deadline.addEventListener("abort", () => resolve(undefined), {
                once: true,
              }),
            ),
          ])
        : { tools: server.tools };
      if (!current.live()) return cancelled();
      if (connection.aborted) return fail("Connection lost. Result unknown.");
      if (!result) return expired();
      if (encode(result).length > toolBytes)
        return fail(
          tool
            ? "Tool did run. Read the result in parts."
            : "Tool list exceeds 256 KiB.",
          "LIMIT_EXCEEDED",
        );
      return finish(result.isError === true ? "error" : "ok", { result });
    } catch (error) {
      if (current.stop.signal.aborted) return cancelled();
      if (connection.aborted) return fail("Connection lost. Result unknown.");
      if (error instanceof ForgeFailure)
        return fail(
          error.error.message +
            (error.error.message.includes("server ended")
              ? " Running commands are gone."
              : ""),
          error.error.code,
        );
      return fail("Tool server failed. Running commands may be gone.");
    }
  };
  return {
    handle,
    async close() {
      slot?.stop.abort();
      await slot?.closed;
    },
  };
}

export function guardDecision(
  root: string,
  server: string,
  tool: string,
  args: Record<string, unknown>,
): CallDecision {
  return checkCall(
    {
      server,
      tool,
      arguments: args,
      homeDir: homedir(),
      forgeDir: root,
      platform: process.platform,
    },
    readGuard(root),
  );
}
