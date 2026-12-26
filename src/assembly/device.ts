import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createDeviceFiles,
  nodeDeviceIdentity,
} from "../adapters/fs/device-identity.ts";
import {
  linuxDeviceFiles,
  MAX_DEVICE_LIST_ENTRIES,
  MAX_DEVICE_READ_BYTES,
} from "../adapters/fs/device-read-files.ts";
import { chosen, choose, forget, localLogin } from "../blocks/device/folder.ts";
import { eligibleFolder, plainChildName } from "../blocks/device/paths.ts";
import { deviceCommands } from "../blocks/device/commands.ts";
import { digest, type OwnerApproval } from "../core/trust/index.ts";
import type { InvocationRequest, ResultEnvelope } from "../generated/types.ts";
import { attendedTerminal, consumeOwnerApproval } from "./approval.ts";

export { deviceCommands };
function ancestor(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = /^\d+ \((.+)\) \S (\d+) /s.exec(stat);
  if (!fields?.[1]) return;
  return { name: fields[1], parent: Number(fields[2]) };
}
function codeDigest() {
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  return digest(
    [
      "./device",
      "../blocks/device/commands",
      "../blocks/device/folder",
      "../blocks/device/paths",
      "../blocks/device/policy",
      "../adapters/fs/device-read-files",
    ]
      .map((name) => digest(readFileSync(new URL(name + ext, import.meta.url))))
      .join(""),
  ).slice(7);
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
  session: { home: string; attended(): boolean } = {
    home: homedir(),
    attended: () =>
      attendedTerminal(
        process.env,
        process.stdin.isTTY === true,
        process.stderr.isTTY === true,
      ) && localLogin(process.env, process.pid, ancestor),
  },
): Promise<ResultEnvelope> {
  const { op, input } = request;
  const denied: ResultEnvelope = {
    ok: false,
    op,
    status: "FAIL",
    warnings: [],
    error: {
      code: "ACCESS_DENIED",
      message: "Device access denied.",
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
  try {
    if (
      !foreground ||
      request.caller !== "human" ||
      !deviceCommands.some((entry) => entry.op === op)
    )
      return denied;
    const device = nodeDeviceIdentity(deviceRoot).acquire();
    const files = createDeviceFiles(deviceRoot, undefined, "device-access");
    const audit = files.lock();
    try {
      if (!files.appendAudit) return denied;
      files.appendAudit(JSON.stringify({ op, at: Date.now() }));
    } finally {
      audit.release();
    }
    if (request.dryRun || process.platform !== "linux" || !session.attended())
      return denied;
    if (!input || typeof input !== "object" || Array.isArray(input))
      return denied;
    const path = "path" in input ? input.path : undefined;
    const name = "name" in input ? input.name : undefined;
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
    const binding = {
      ...input,
      identity,
      folderId: grant?.folderId ?? null,
      target: target ?? null,
    };
    const proof = await approve(
      { ...request, input: binding },
      JSON.stringify({ op, folder: target, file: name }),
    );
    if (!proof || !consumeOwnerApproval(proof, op, binding)) return denied;
    const lock = files.lock();
    try {
      if (op === "device.forget") {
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
      const home = session.home;
      const opened = await reader.openChosenFolder(target, (evidence) =>
        eligibleFolder(target, {
          ...evidence,
          home,
          protectedRoots: [
            deviceRoot,
            join(home, ".forge"),
            process.env.FORGE_HOME ?? join(home, ".forge"),
          ],
        }),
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
                files: result.value.map((entry) => entry.name),
                truncated: result.truncated,
              })
            : denied;
        }
        if (typeof name !== "string") return denied;
        const result = await folder.read(name, MAX_DEVICE_READ_BYTES);
        return result.ok && valid()
          ? success({
              text: new TextDecoder().decode(result.value.value),
              truncated: result.truncated,
            })
          : denied;
      } finally {
        await folder.close();
      }
    } finally {
      lock.release();
    }
  } catch {
    return denied;
  }
}
