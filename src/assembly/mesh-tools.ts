import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as io from "../adapters/fs/durable-io.ts";
import { onAbort } from "../contract/abort.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { parseUntrustedJson } from "../contract/untrusted.ts";
import { resolvePinnedPeer } from "../contract/mesh-config.ts";
import { readGuard } from "./mesh-config.ts";
import { access, isKillFailure, launch } from "./mesh-tool-server.ts";
import { toolsPrefix, toolBytes } from "./mesh-tool-request.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";
import { checkCall } from "./tool-guard.ts";
import { validToolName } from "./tool-server.ts";

const encode = (value: object) => Buffer.from(JSON.stringify(value));
function read(root: string, file: string, limit: number) {
  const path = join(root, file);
  const held = io.inspect(path);
  return held
    ? io.readPrivateText(root, path, limit, held, undefined, true)
    : undefined;
}
function record(root: string, event: object) {
  const file = "mesh-tools.jsonl";
  const old = read(root, file, 2097152) ?? "";
  const lines =
    old.length > 262144 ? old.slice(old.indexOf("\n", 131072) + 1) : old;
  io.writePrivateTextAtomic(
    join(root, file),
    lines + JSON.stringify({ at: Date.now(), ...event }) + "\n",
  );
}
function race<T>(work: Promise<T>, ms: number, cancel?: AbortSignal) {
  let stopAbort = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<undefined>((resolve) => {
    const abort = () => {
      clearTimeout(timer);
      resolve(undefined);
    };
    timer = setTimeout(abort, ms);
    if (cancel) stopAbort = onAbort(cancel, abort);
  });
  return Promise.race([work, limit]).finally(() => {
    clearTimeout(timer);
    stopAbort();
  });
}
export function answerTools(
  root: string,
  clock: () => number = () => performance.now(),
  callMs = 55000,
  startupMs?: number,
): {
  handle: MeshAnswer["handle"];
  close(): Promise<void>;
} {
  let slot: ReturnType<typeof launch> | undefined;
  const started = new WeakSet<ReturnType<typeof launch>>();
  const handle: MeshAnswer["handle"] = async (request, peer, connection) => {
    const start = clock();
    const parsed = parseUntrustedJson(request.subarray(toolsPrefix.length));
    const invalid = encode({ error: "Invalid tool request." });
    if (!parsed.ok || !parsed.value || typeof parsed.value !== "object")
      return invalid;
    const fields = parsed.value as Record<string, unknown>;
    const { id, tool, arguments: args } = fields;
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
    let rule = "allowed";
    function finish(result: string, value: object, code?: string) {
      const durationMs = Math.round(clock() - start);
      let warning: string | undefined;
      if (tool)
        try {
          record(root, { ...base, result, rule, code, durationMs });
        } catch {
          warning = "The answering device could not record this call.";
        }
      return encode({ id, ...value, ...(warning && { warning }) });
    }
    const fail = (error: string, code = "UNAVAILABLE") =>
      finish("failed", { error, code }, code);
    const ended = () =>
      fail(
        "Tool access stopped. Running commands for all devices have ended.",
        "INVOCATION_CANCELLED",
      );
    const ref: { current?: ReturnType<typeof launch> } = {};
    const unended = () =>
      fail("Tool program may still be running.", "INVOCATION_CANCELLED");
    const cancelled = (wait = ref.current?.stop.signal.aborted) =>
      wait && ref.current ? ref.current.closed.then(ended, unended) : ended();
    const stopAndCancel = (target?: ReturnType<typeof launch>) => {
      if (!target) return cancelled(false);
      ref.current = target;
      target.stop.abort();
      return cancelled(true);
    };
    const expired = () =>
      fail(
        "No answer yet. The command may still be running." +
          (tool === "start_process" ? " Check list_sessions." : ""),
        "INVOCATION_TIMEOUT",
      );
    const notSent = (why: string, code = "UNAVAILABLE") =>
      fail(why + " Nothing was sent; it is safe to ask again.", code);
    let sent = false;
    const lost = () =>
      sent
        ? fail("Connection lost. Result unknown.")
        : notSent("Connection lost before sending.");
    const allowed = access(root);
    if (!allowed && slot) return stopAndCancel(slot);
    const pinned = allowed && resolvePinnedPeer(allowed.config, peer.nodeId);
    if (
      !allowed ||
      !pinned ||
      pinned.role !== peer.role ||
      !pinned.publicKey.equals(peer.publicKey)
    )
      return encode({ id, error: "Tool access is off or device is unpaired." });
    if (tool)
      try {
        record(root, { ...base, result: "requested" });
      } catch {
        return encode({
          id,
          error:
            "Could not record the request. Nothing was sent; it is safe to ask again.",
          code: "UNAVAILABLE",
        });
      }
    function guard(server: string) {
      if (!validToolName(tool)) return;
      try {
        const rules = readGuard(root);
        const { platform } = process;
        const location = { homeDir: homedir(), forgeDir: root, platform };
        const input = args as Record<string, unknown>;
        const call = { server, tool, arguments: input, ...location };
        const decision = checkCall(call, rules);
        if (decision.result === "run") return;
        rule = decision.rule;
        return fail(decision.result + ": " + decision.message, "INPUT_INVALID");
      } catch {
        rule = "check-failed";
        return fail("Cannot read or validate mesh-guard.json.");
      }
    }
    const { name } = allowed.settings;
    const blocked = guard(name);
    if (blocked) return blocked;
    if (!isDeepStrictEqual(allowed, access(root))) return stopAndCancel(slot);
    if (connection.aborted) return lost();
    if (!slot) {
      const next = launch(root, allowed, startupMs);
      slot = next;
      void next.closed.then(
        () => (slot === next ? (slot = undefined) : undefined),
        () => next.stop.abort(),
      );
    }
    const current = (ref.current = slot);
    if (!current.live()) return cancelled();
    const left = () => Math.max(0, Math.ceil(callMs + start - clock()));
    try {
      const server = await race(current.ready, left(), connection);
      if (!server) {
        if (!current.live()) return cancelled();
        return connection.aborted
          ? lost()
          : notSent("Tool server is still starting.");
      }
      started.add(current);
      const refused = guard(
        server.name === "desktop-commander" ? server.name : name,
      );
      if (refused) return refused;
      if (!current.live() || !isDeepStrictEqual(allowed, access(root)))
        return stopAndCancel(current);
      if (connection.aborted) return lost();
      if (clock() - start >= callMs)
        return notSent("No time left before sending.");
      const result = tool
        ? await race(
            server.call(
              tool,
              args as Record<string, unknown>,
              connection,
              () => {
                sent = true;
              },
            ),
            left(),
          )
        : { tools: server.tools };
      if (!current.live()) return cancelled();
      if (connection.aborted) return lost();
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
      if (current.stop.signal.aborted || isKillFailure(error))
        return stopAndCancel(current);
      if (connection.aborted) return lost();
      const dot = (text: string) => (text.endsWith(".") ? text : text + ".");
      if (!sent) {
        const code =
          error instanceof ForgeFailure ? error.error.code : undefined;
        if (!started.has(current))
          return notSent(
            error instanceof ForgeFailure
              ? "Tool server could not start: " + dot(error.error.message)
              : "Tool server could not start.",
            code,
          );
        return notSent(
          error instanceof ForgeFailure
            ? dot(error.error.message) +
                (error.error.message.includes("server ended")
                  ? " Running commands are gone."
                  : "")
            : "Tool server failed. Running commands may be gone.",
          code,
        );
      }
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
