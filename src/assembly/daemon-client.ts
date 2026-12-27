import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { readPrivateKeyText } from "../adapters/fs/durable-io.ts";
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
const KEY_TEXT = /^[0-9a-f]{64}$/;

export type DaemonOutcome =
  DaemonReply | { readonly kind: "absent" } | { readonly kind: "failed" };

export async function readDaemonKey(
  deviceRoot: string,
  keyPath: string,
): Promise<Buffer | "absent" | "untrusted"> {
  const read = readPrivateKeyText(deviceRoot, keyPath, 64);
  if (read.kind !== "ok") return read.kind;
  if (!KEY_TEXT.test(read.text)) return "untrusted";
  if (process.platform === "win32") {
    try {
      const { verifyWindowsDaemonKey } =
        await import("./daemon-windows-key.ts");
      verifyWindowsDaemonKey(deviceRoot, keyPath, read.identity);
    } catch {
      return "untrusted";
    }
  }
  return Buffer.from(read.text, "hex");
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

const VALUE_FLAGS = new Set([
  "--project",
  "--input",
  "--format",
  "--request-id",
]);

function isBlockDevInvocation(argv: readonly string[]): boolean {
  const words: string[] = [];
  for (
    let i = 0;
    i < argv.length && argv[i] !== "--" && words.length < 2;
    i += 1
  ) {
    const arg = argv[i]!;
    if (VALUE_FLAGS.has(arg)) i += 1;
    else if (!arg.startsWith("-")) words.push(arg);
  }
  return (
    words[0] === "block.dev" || (words[0] === "block" && words[1] === "dev")
  );
}

export async function daemonCliCall(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<DaemonOutcome> {
  if (argv[0] === "--mcp" || argv[0] === "--hook" || isBlockDevInvocation(argv))
    return { kind: "failed" };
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
