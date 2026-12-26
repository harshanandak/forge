import { deviceRootOverride } from "../adapters/fs/private-location.ts";
import { userInfo } from "node:os";
import { join } from "node:path";
import {
  protectedFolders,
  createDeviceFiles,
  deviceSource,
  nodeDeviceIdentity,
} from "../adapters/fs/device-identity.ts";
import {
  linuxDeviceFiles,
  MAX_DEVICE_LIST_ENTRIES,
  MAX_DEVICE_READ_BYTES,
} from "../adapters/fs/device-read-files.ts";
import { randomUUID } from "node:crypto";
import { classify } from "../core/classify/classify.ts";
import { escapeDisplayText } from "../contract/display-text.ts";
import { localSeat } from "../adapters/fs/device-session.ts";
import {
  chosen,
  choose,
  forget,
  forgetRecord,
} from "../blocks/device/folder.ts";
import { eligibleFolder, plainChildName } from "../blocks/device/paths.ts";
import { deviceCommands } from "../blocks/device/commands.ts";
import { digest, type OwnerApproval } from "../core/trust/index.ts";
import type { DeviceFiles } from "../ports/device-files.ts";
import type { InvocationRequest, ResultEnvelope } from "../generated/types.ts";
import {
  attendedTerminal,
  consumeOwnerApproval,
  terminalConfirmation,
} from "./approval.ts";

export { deviceCommands };
export function accessRoot(
  env: NodeJS.ProcessEnv = process.env,
  account: () => { homedir: string } = userInfo,
): string {
  return deviceRootOverride(env) ?? join(account().homedir, ".forge");
}
function codeDigest() {
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  return digest(
    [
      "./device",
      "../adapters/fs/device-session",
      "../blocks/device/commands",
      "../blocks/device/folder",
      "../blocks/device/paths",
      "../blocks/device/policy",
      "../adapters/fs/device-read-files",
    ]
      .map((name) => digest(deviceSource(new URL(name + ext, import.meta.url))))
      .join(""),
  ).slice(7);
}
function accessFiles(deviceRoot: string): DeviceFiles {
  return createDeviceFiles({ deviceRoot }, undefined, "device-access");
}
export async function deviceCall(
  request: InvocationRequest,
  foreground: boolean,
  deviceRoot: string,
  root: string,
  approve: (
    bound: InvocationRequest,
    ask: string,
  ) => Promise<OwnerApproval | undefined>,
  session: { home: string; platform?: NodeJS.Platform; attended(): boolean } = {
    get home() {
      return userInfo().homedir;
    },
    attended: () =>
      attendedTerminal(
        process.env,
        process.stdin.isTTY === true,
        process.stderr.isTTY === true,
      ) && localSeat(process.env, process.pid, process.getuid!()),
  },
  files: DeviceFiles = accessFiles(deviceRoot),
): Promise<ResultEnvelope> {
  const { op, input } = request;
  const platform = session.platform ?? process.platform;
  const denied: ResultEnvelope = {
    ok: false,
    op,
    status: "FAIL",
    warnings: [],
    error: {
      code: "ACCESS_DENIED",
      message:
        platform === "linux"
          ? "Device access denied."
          : "Device access works only on Linux.",
      retry: "never",
    },
  };
  const success = (result: unknown): ResultEnvelope => ({
    ok: true,
    status: "OK",
    op,
    warnings: [],
    result,
  });
  const command = deviceCommands.find((entry) => entry.op === op);
  if (!command) return denied;
  const id = randomUUID();
  let held: ReturnType<typeof files.lock> | undefined;
  let unattended = false;
  try {
    unattended =
      !foreground ||
      request.caller !== "human" ||
      platform !== "linux" ||
      !session.attended();
    held = files.lock();
    const counter = "refused.txt";
    const value = files.read(counter) ?? "0000000000 0000000000000";
    if (!/^\d{10} \d{13}$/.test(value)) return denied;
    const count = Number(value.slice(0, 10));
    if (unattended) {
      writeCount(files, count + 1);
      return denied;
    }
    if (!files.appendAudit) return denied;
    files.appendAudit(
      JSON.stringify({ kind: "attempt", id, op, at: Date.now(), count }),
    );
    const perform = async (): Promise<ResultEnvelope> => {
      if (count) files.write(counter, "0000000000 " + value.slice(11));
      held?.release();
      held = undefined;
      const device = nodeDeviceIdentity(deviceRoot).acquire();
      if (request.dryRun) return denied;
      if (!input || typeof input !== "object" || Array.isArray(input))
        return denied;
      const path = "path" in input ? input.path : undefined;
      const name = "name" in input ? input.name : undefined;
      const args = command.declaration.args ?? [];
      if (
        Object.keys(input).length !== args.length ||
        args.some((key) => !Object.hasOwn(input, key))
      )
        return denied;
      const identity = {
        person: String(process.getuid!()),
        device,
        project: digest(root),
        blockDigest: codeDigest(),
      };
      const operation = op === "device.read" ? "read" : "list";
      const access = op === "device.read" || op === "device.list";
      const grant = access
        ? chosen(files, identity, operation, Date.now())
        : undefined;
      if (access && !grant) return denied;
      if (op === "device.read" && !plainChildName(name)) return denied;
      const target = grant?.path ?? path;
      if (op !== "device.forget" && typeof target !== "string") return denied;
      const home = session.home;
      const roots = () => ({
        home,
        protectedRoots: protectedFolders([
          deviceRoot,
          join(home, ".forge"),
          join(root, ".forge"),
          ...(process.env.FORGE_HOME?.trim() ? [process.env.FORGE_HOME] : []),
        ]),
      });
      if (
        typeof target === "string" &&
        (!eligibleFolder(target, {
          ...roots(),
          resolvedPath: target,
          filesystem: "local",
        }) ||
          classify(target).hasNonPiiFinding)
      )
        return denied;
      if (typeof name === "string" && classify(name).hasNonPiiFinding)
        return denied;
      const record = op === "device.forget" ? forgetRecord(files) : undefined;
      const storage = deviceRootOverride(process.env) ? deviceRoot : undefined;
      const binding = {
        record: record?.raw === undefined ? null : digest(record.raw),
        storage: storage ?? null,
        ...input,
        identity,
        folderId: grant?.folderId ?? null,
        target: target ?? null,
      };
      const proof = await approve(
        { ...request, input: binding },
        terminalConfirmation +
          escapeDisplayText(
            JSON.stringify({
              op,
              folder: record?.path ?? target,
              file: name,
              storage,
            }),
          ),
      );
      held = files.lock();
      if (
        !proof ||
        !consumeOwnerApproval(proof, op, binding) ||
        !session.attended()
      )
        return denied;
      if (op === "device.forget") {
        if (forgetRecord(files).raw !== record?.raw) return denied;
        forget(files);
        return success({ removed: true });
      }
      if (typeof target !== "string") return denied;
      const current = () => chosen(files, identity, operation, Date.now());
      const valid = () => {
        const now = current();
        return now && now.folderId === grant?.folderId && now.path === target;
      };
      if (access && !valid()) return denied;
      const reader = linuxDeviceFiles();
      if (!reader.supported) return denied;
      const opened = await reader.openChosenFolder(target, (evidence) =>
        eligibleFolder(target, { ...roots(), ...evidence }),
      );
      if (!opened.ok) return denied;
      const { folder } = opened;
      try {
        if (op === "device.choose") {
          choose(files, identity, target, Date.now());
          return success({ chosen: true });
        }
        if (operation === "list") {
          const result = await folder.list(MAX_DEVICE_LIST_ENTRIES);
          return result.ok && valid()
            ? success({
                files: result.value.map((entry) =>
                  escapeDisplayText(entry.name),
                ),
                truncated: result.truncated,
              })
            : denied;
        }
        if (typeof name !== "string") return denied;
        const result = await folder.read(name, MAX_DEVICE_READ_BYTES);
        return result.ok && valid()
          ? success({
              text: escapeDisplayText(
                new TextDecoder().decode(result.value.value),
              ),
            })
          : denied;
      } finally {
        await folder.close();
      }
    };
    const result = await perform().catch(() => denied);
    try {
      held ??= files.lock();
      const outcome = result.ok ? "allowed" : "refused";
      files.appendAudit(JSON.stringify({ kind: "result", id, outcome }));
      return result;
    } catch {
      if (result.ok && op === "device.forget")
        return {
          ...result,
          warnings: [{ code: "INTERNAL", message: "Audit result missing." }],
        };
      if (result.ok && op === "device.choose") {
        try {
          forget(files);
        } catch {
          const message =
            "A folder may still be chosen. Run forge device forget.";
          return { ...denied, error: { ...denied.error, message } };
        }
      }
      return denied;
    }
  } catch {
    if (unattended && !held) countRefusal(deviceRoot, op);
    return denied;
  } finally {
    held?.release();
  }
}

const pending = new Map<string, number>();
export function countRefusal(root: string, op: string): void {
  if (!op.startsWith("device.")) return;
  const count = pending.get(root) ?? 0;
  pending.set(root, count + 1);
  if (count) return;
  function flush(retries: number) {
    try {
      const files = accessFiles(root);
      const lock = files.lock();
      try {
        const value = files.read("refused.txt") ?? "0000000000 0000000000000";
        if (/^\d{10} \d{13}$/.test(value))
          writeCount(files, Number(value.slice(0, 10)) + pending.get(root)!);
        pending.delete(root);
      } finally {
        lock.release();
      }
    } catch {
      if (pending.has(root) && retries)
        setTimeout(() => flush(retries - 1), 10);
      else pending.delete(root);
    }
  }
  setImmediate(() => flush(5));
}

function writeCount(files: DeviceFiles, count: number) {
  files.write(
    "refused.txt",
    String(Math.min(count, 9999999999)).padStart(10, "0") + " " + Date.now(),
  );
}
