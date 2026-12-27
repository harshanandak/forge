import { uptime, userInfo } from "node:os";
import { join } from "node:path";
import {
  createDeviceFiles,
  nodeDeviceIdentity,
  protectedFolders,
} from "../adapters/fs/device-identity.ts";
import {
  linuxDeviceFiles,
  MAX_DEVICE_LIST_ENTRIES,
  MAX_DEVICE_READ_BYTES,
} from "../adapters/fs/device-read-files.ts";
import {
  chosen,
  type FolderDevice,
  type FolderIdentity,
} from "../blocks/device/folder.ts";
import {
  escapeDisplayText,
  quoteDisplayText,
} from "../contract/display-text.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { digest } from "../core/trust/index.ts";
import type { ResultEnvelope } from "../generated/types.ts";
import type { OpenDeviceFolder } from "../ports/device-files.ts";
import type { OwnedHandle } from "../ports/lifetime.ts";
import { ATTENDED_CODE_LIFETIME_MS, attendedTerminal } from "./approval.ts";

export const REMOTE_MARKERS: readonly string[] = [
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
];
export const CI_MARKERS: readonly string[] = [
  "CI",
  "JENKINS_URL",
  "TEAMCITY_VERSION",
  "TF_BUILD",
];
const STOPPED = new Set(["INVOCATION_TIMEOUT", "INVOCATION_CANCELLED"]);

const refusal = (code: string, message: string) =>
  new ForgeFailure({ code, message, retry: "never" });
const denied = (message = "The folder request was refused.") =>
  refusal("ACCESS_DENIED", message);

export function typedLocally(
  env: Readonly<Record<string, string | undefined>>,
  terminal: { stdin: boolean; stdout: boolean; stderr: boolean },
): boolean {
  return (
    terminal.stdout &&
    attendedTerminal(env, terminal.stdin, terminal.stderr) &&
    REMOTE_MARKERS.every((name) => env[name] === undefined) &&
    CI_MARKERS.every((name) => !env[name])
  );
}

export interface FolderHost {
  readonly device: FolderDevice;
  identity(): FolderIdentity;
  audit(line: string): void;
  ask(question: string, signal: AbortSignal): Promise<boolean>;
  print(text: string): void;
}

export interface FolderSession {
  open(): OwnedHandle<undefined>;
  request(
    signal: AbortSignal,
    operation: "list" | "read",
    name?: unknown,
  ): Promise<void>;
  seal(result: ResultEnvelope): ResultEnvelope;
}

export function localFolderHost(
  call: Record<"root" | "deviceRoot" | "block" | "blockDigest", string>,
  ask: FolderHost["ask"],
): FolderHost {
  const { root, deviceRoot, block, blockDigest } = call;
  const files = createDeviceFiles({ deviceRoot }, undefined, "device-access");
  const home = userInfo().homedir;
  const own = [deviceRoot, join(home, ".forge"), join(root, ".forge")];
  return {
    ask,
    print: (text) => void process.stdout.write(text),
    audit: (line) => files.appendAudit!(line),
    identity: () => ({
      person: String(process.getuid?.()),
      device: nodeDeviceIdentity(deviceRoot).read() ?? "",
      project: digest(root),
      block,
      blockDigest,
    }),
    device: {
      reader: linuxDeviceFiles(),
      files,
      home,
      protectedRoots: protectedFolders(own),
      atDevice: () =>
        process.getuid?.() === process.geteuid?.() &&
        typedLocally(process.env, {
          stdin: process.stdin.isTTY,
          stdout: process.stdout.isTTY,
          stderr: process.stderr.isTTY,
        }),
      clock: () => ({ now: Date.now(), uptimeMs: uptime() * 1000 }),
    },
  };
}

async function output(
  folder: OpenDeviceFolder,
  path: string,
  name: string | undefined,
): Promise<string> {
  const place = quoteDisplayText(path);
  if (name === undefined) {
    const found = await folder.list(MAX_DEVICE_LIST_ENTRIES);
    if (!found.ok) throw denied();
    const names = found.value.map(
      (entry) => `${escapeDisplayText(entry.name, "fragment")}\n`,
    );
    const cut = found.truncated ? "The list was cut short.\n" : "";
    return `Files in ${place}: ${names.length}\n${names.join("")}${cut}`;
  }
  const found = await folder.read(name, MAX_DEVICE_READ_BYTES);
  if (!found.ok) throw denied();
  const file = quoteDisplayText(name);
  const text = escapeDisplayText(new TextDecoder().decode(found.value.value));
  const cut = found.truncated ? "The text was cut short.\n" : "";
  return `File ${file} in ${place}:\n${text}\n${cut}End of ${file}.\n`;
}

export function folderSession(
  call: { readonly requestId: string; readonly block: string },
  host: FolderHost,
): FolderSession {
  const { device } = host;
  let opened = false;
  let used = false;
  let failed: ForgeFailure | undefined;
  let running: Promise<unknown> = Promise.resolve();

  const show: FolderSession["request"] = async (signal, operation, name) => {
    if (used) throw denied("One command can make only one folder request.");
    used = true;
    if (!device.atDevice())
      throw refusal(
        "UNAVAILABLE",
        "Folder access needs a command typed in a local terminal, not over SSH, in CI or in an agent session, with nothing redirected.",
      );
    if (!device.reader.supported)
      throw refusal("UNAVAILABLE", "Folder access works only on Linux.");
    const identity = host.identity();
    let folderId: string | undefined;
    const record = (outcome: string) => {
      const at = device.clock().now;
      host.audit(
        JSON.stringify({ id: call.requestId, operation, at, outcome }),
      );
    };
    const locked = async (run: () => void | Promise<void>) => {
      const lock = device.files.lock();
      try {
        await run();
      } finally {
        lock.release();
      }
    };
    const withChoice = async <T>(
      use: (folder: OpenDeviceFolder, path: string) => T | Promise<T>,
    ): Promise<T> => {
      const now = await chosen(device, identity);
      try {
        folderId ??= now?.folderId;
        if (!now || now.folderId !== folderId || signal.aborted) throw denied();
        return await use(now.folder, now.path);
      } finally {
        await now?.folder.close();
      }
    };
    try {
      const typedName = typeof name === "string" ? name : "";
      const file = operation === "read" ? typedName : undefined;
      if (file === "" || typedName.length > 255) throw denied();
      const path = await withChoice((_folder, place) => place);
      const wants = file
        ? `show the file ${quoteDisplayText(file)}`
        : "list the file names";
      const askedAt = device.clock().uptimeMs;
      const confirmed = await host.ask(
        `Block ${quoteDisplayText(call.block)} asks Forge to ${wants} in the folder ${quoteDisplayText(path)}, once, in this terminal.\nThis checks that the command was typed in a terminal. It can't prove that a person is there.`,
        signal,
      );
      const waited = device.clock().uptimeMs - askedAt;
      if (!confirmed || signal.aborted || waited >= ATTENDED_CODE_LIFETIME_MS)
        throw denied();
      const text = await withChoice((folder) => output(folder, path, file));
      await locked(() =>
        withChoice(() => {
          record("shown");
          host.print(text);
        }),
      );
    } catch {
      await locked(() => record("refused")).catch(() => undefined);
      throw denied();
    }
  };

  return {
    open() {
      opened = true;
      const close = () => running.then(() => undefined);
      return { ownership: "owned", value: undefined, close };
    },
    request(...input) {
      const pending = show(...input).catch((error: unknown) => {
        failed = error instanceof ForgeFailure ? error : denied();
        throw failed;
      });
      running = Promise.allSettled([running, pending]);
      return pending;
    },
    seal(result) {
      if (!opened) return result;
      if (result.ok && !failed) return { ...result, result: {}, warnings: [] };
      const code = result.ok ? "" : result.error.code;
      const { error } = STOPPED.has(code)
        ? refusal(code, "The folder command was stopped.")
        : (failed ??
          refusal("BLOCK_EXECUTION_FAILED", "The folder command failed."));
      const op = result.op === undefined ? {} : { op: result.op };
      return { ok: false, ...op, status: "FAIL", error, warnings: [] };
    },
  };
}
