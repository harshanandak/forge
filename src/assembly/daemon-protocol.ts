import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";
import { deviceRootOverride } from "../adapters/fs/private-location.ts";
import { buildIdentity, buildModified } from "../version.ts";
import type { EngineReply } from "./engine.ts";

export const DAEMON_IDLE_MS: number = 10 * 60_000;
export const DAEMON_MAX_FRAME_BYTES: number = 64 * 1024 * 1024;
export const DAEMON_UNIX_PATH_LIMIT = 100;
const FRAME_HEADER_BYTES = 4;

export interface DaemonEndpoint {
  readonly address: string;
  readonly keyPath: string;
}

export interface DaemonHello {
  readonly v: 1;
  readonly kind: "hello";
  readonly nonce: string;
}

export interface DaemonChallenge {
  readonly v: 1;
  readonly kind: "challenge";
  readonly nonce: string;
  readonly proof: string;
}

export interface DaemonCliRequest {
  readonly v: 1;
  readonly kind: "cli";
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export type DaemonReply = EngineReply;

type DaemonMessage =
  | DaemonHello
  | DaemonChallenge
  | (DaemonCliRequest & { readonly proof: string })
  | DaemonReply;

export function daemonDeviceRoot(
  env: Readonly<Record<string, string | undefined>>,
): string {
  return resolve(deviceRootOverride(env) ?? join(homedir(), ".forge"));
}

const PROOF_TEXT = /^[0-9a-f]{64}$/;

export function daemonBuild(): string {
  const { version, commit, dirty } = buildIdentity;
  return `${version}\0${commit ?? ""}\0${String(dirty)}\0${String(buildModified())}`;
}

export function daemonEndpoint(
  deviceRoot: string,
  build: string = daemonBuild(),
  platform: NodeJS.Platform = process.platform,
): DaemonEndpoint {
  const id = createHash("sha256")
    .update(`${deviceRoot}\0${build}`)
    .digest("hex")
    .slice(0, 24);
  const local = platform === "win32" ? join : posix.join;
  return {
    address:
      platform === "win32"
        ? `\\\\.\\pipe\\forge-daemon-${id}`
        : posix.join(deviceRoot, `daemon-${id}.sock`),
    keyPath: local(deviceRoot, `daemon-${id}.key`),
  };
}

export function daemonAddressUsable(
  address: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    platform === "win32" ||
    Buffer.byteLength(address, "utf8") <= DAEMON_UNIX_PATH_LIMIT
  );
}

export function daemonProof(
  key: Buffer,
  role: "server" | "client",
  nonce: string,
): string {
  return createHmac("sha256", key).update(`${role}\0${nonce}`).digest("hex");
}

export function provenBy(
  key: Buffer,
  role: "server" | "client",
  nonce: string,
  proof: unknown,
): boolean {
  const expected = Buffer.from(daemonProof(key, role, nonce));
  return (
    typeof proof === "string" &&
    PROOF_TEXT.test(proof) &&
    timingSafeEqual(Buffer.from(proof), expected)
  );
}

export function encodeFrame(message: DaemonMessage): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function createFrameReader(): (chunk: Buffer) => unknown[] {
  let chunks: Buffer[] = [];
  let total = 0;
  return (chunk) => {
    chunks.push(chunk);
    total += chunk.length;
    const frames: unknown[] = [];
    while (total >= FRAME_HEADER_BYTES) {
      if (chunks[0]!.length < FRAME_HEADER_BYTES)
        chunks = [Buffer.concat(chunks, total)];
      const length = chunks[0]!.readUInt32LE(0);
      if (length > DAEMON_MAX_FRAME_BYTES)
        throw new RangeError("Daemon frame exceeds the size limit.");
      const end = FRAME_HEADER_BYTES + length;
      if (total < end) break;
      const buffered =
        chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
      frames.push(
        JSON.parse(
          buffered.subarray(FRAME_HEADER_BYTES, end).toString("utf8"),
        ) as unknown,
      );
      const rest = buffered.subarray(end);
      chunks = rest.length === 0 ? [] : [rest];
      total = rest.length;
    }
    return frames;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}

export function parseHello(value: unknown): DaemonHello | undefined {
  return isRecord(value) &&
    value.v === 1 &&
    value.kind === "hello" &&
    typeof value.nonce === "string"
    ? { v: 1, kind: "hello", nonce: value.nonce }
    : undefined;
}

export function parseChallenge(value: unknown): DaemonChallenge | undefined {
  return isRecord(value) &&
    value.v === 1 &&
    value.kind === "challenge" &&
    typeof value.nonce === "string" &&
    typeof value.proof === "string"
    ? { v: 1, kind: "challenge", nonce: value.nonce, proof: value.proof }
    : undefined;
}

export function parseCliRequest(
  value: unknown,
): (DaemonCliRequest & { readonly proof: unknown }) | undefined {
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    value.kind !== "cli" ||
    !Array.isArray(value.argv) ||
    !value.argv.every((arg: unknown) => typeof arg === "string") ||
    typeof value.cwd !== "string" ||
    !isStringRecord(value.env)
  )
    return undefined;
  return {
    v: 1,
    kind: "cli",
    argv: value.argv,
    cwd: value.cwd,
    env: value.env,
    proof: value.proof,
  };
}

export function parseReply(value: unknown): DaemonReply | undefined {
  if (!isRecord(value) || value.v !== 1) return undefined;
  if (
    value.kind === "done" &&
    typeof value.exitCode === "number" &&
    Number.isInteger(value.exitCode) &&
    typeof value.stdout === "string"
  )
    return {
      v: 1,
      kind: "done",
      exitCode: value.exitCode,
      stdout: value.stdout,
    };
  if (value.kind === "decline" && typeof value.reason === "string")
    return { v: 1, kind: "decline", reason: value.reason };
  return undefined;
}
