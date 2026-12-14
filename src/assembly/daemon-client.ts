import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import {
  entryIdentity,
  errorCode,
  readPrivateText,
} from "../adapters/fs/durable-io.ts";
import {
  createFrameReader,
  daemonAddressUsable,
  daemonDeviceRoot,
  daemonEndpoint,
  daemonProof,
  encodeFrame,
  parseChallenge,
  parseReply,
  provenBy,
  type DaemonCliRequest,
  type DaemonReply,
} from "./daemon-protocol.ts";

export const DAEMON_REPLY_DEADLINE_MS = 30_000;
const ABSENT_CODES = new Set(["ENOENT", "ECONNREFUSED"]);

export type DaemonOutcome =
  DaemonReply | { readonly kind: "absent" } | { readonly kind: "failed" };

const KEY_TEXT = /^[0-9a-f]{64}$/;

async function verifiedWindowsKey(
  deviceRoot: string,
  keyPath: string,
): Promise<NonNullable<ReturnType<typeof entryIdentity>>> {
  const [{ windowsPrivateFiles }, { privateFileGuard }] = await Promise.all([
    import("../adapters/process/windows-acl.ts"),
    import("../adapters/store-sqlite/private-files.ts"),
  ]);
  const guard = privateFileGuard(windowsPrivateFiles(), {
    requireOwner: "device",
    verifyOnly: true,
  });
  guard.directory(deviceRoot);
  const held = entryIdentity(keyPath);
  guard.file(keyPath);
  if (held === undefined) throw new Error("Daemon key changed while verified");
  return held;
}

export async function readDaemonKey(
  deviceRoot: string,
  keyPath: string,
): Promise<Buffer | "absent" | "untrusted"> {
  try {
    const held =
      process.platform === "win32"
        ? await verifiedWindowsKey(deviceRoot, keyPath)
        : undefined;
    const text = readPrivateText(deviceRoot, keyPath, 64, held);
    return KEY_TEXT.test(text) ? Buffer.from(text, "hex") : "untrusted";
  } catch (error) {
    return errorCode(error) === "ENOENT" ? "absent" : "untrusted";
  }
}

export function requestDaemon(
  address: string,
  key: Buffer,
  request: DaemonCliRequest,
  deadlineMs: number = DAEMON_REPLY_DEADLINE_MS,
): Promise<DaemonOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let challenged = false;
    const nonce = randomBytes(16).toString("hex");
    const socket = connect(address);
    const read = createFrameReader();
    const finish = (outcome: DaemonOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(
      () => finish({ kind: "failed" }),
      deadlineMs,
    ).unref();
    const receive = (frame: unknown): void => {
      if (challenged) {
        finish(parseReply(frame) ?? { kind: "failed" });
        return;
      }
      const challenge = parseChallenge(frame);
      if (
        challenge === undefined ||
        !provenBy(key, "server", nonce, challenge.proof)
      ) {
        finish({ kind: "failed" });
        return;
      }
      challenged = true;
      socket.write(
        encodeFrame({
          ...request,
          proof: daemonProof(key, "client", challenge.nonce),
        }),
      );
    };
    socket.once("connect", () =>
      socket.write(encodeFrame({ v: 1, kind: "hello", nonce })),
    );
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of read(chunk)) receive(frame);
      } catch {
        finish({ kind: "failed" });
      }
    });
    socket.once("error", (error: NodeJS.ErrnoException) =>
      finish(
        ABSENT_CODES.has(error.code ?? "")
          ? { kind: "absent" }
          : { kind: "failed" },
      ),
    );
    socket.once("close", () => finish({ kind: "failed" }));
  });
}

function stringEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const strings: Record<string, string> = {};
  for (const [name, value] of Object.entries(env))
    if (value !== undefined) strings[name] = value;
  return strings;
}

export async function daemonCliCall(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<DaemonOutcome> {
  if (argv[0] === "--mcp" || argv[0] === "--hook") return { kind: "failed" };
  const deviceRoot = daemonDeviceRoot(env);
  const { address, keyPath } = daemonEndpoint(deviceRoot);
  if (!daemonAddressUsable(address)) return { kind: "failed" };
  const key = await readDaemonKey(deviceRoot, keyPath);
  if (key === "absent") return { kind: "absent" };
  if (key === "untrusted") return { kind: "failed" };
  return await requestDaemon(address, key, {
    v: 1,
    kind: "cli",
    argv,
    cwd,
    env: stringEnv(env),
  });
}
