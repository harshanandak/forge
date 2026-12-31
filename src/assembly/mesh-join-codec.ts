import { privateLanIPv4 } from "./mesh-lan.ts";
import { strongKey } from "../contract/strong-key.ts";
import { isIP } from "node:net";
import {
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  validateMeshNodeConfig,
  type MeshNodeConfig,
} from "../contract/mesh-config.ts";

export type JoinPeer = Omit<MeshNodeConfig["peers"][number], "ssh">;
export type JoinInvite = {
  network?: "lan";
  inviter: JoinPeer;
  addresses: string[];
  port: number;
};
export type JoinClaim = { body: JoinPeer; signature: string; mac: string };
export type GrantBody = {
  transcript: string;
  publicKeyPem: string;
  nodeId: string;
  role: JoinPeer["role"];
  time: number;
};
export type JoinGrant = GrantBody & { signature: string };
export type JoinReply =
  | { status: "pending" }
  | { status: "done"; peer: JoinPeer; grant: JoinGrant }
  | {
      status: "refused";
      reason: "expired" | "used" | "trusted" | "wrong-code" | "invalid";
    };

const version = "forge-join/2";
const networkVersion = "forge-join/3";
function endpoint(value: JoinPeer) {
  const result = peer(value);
  if (!result.lan || result.tailscale || !privateLanIPv4(result.lan.host))
    invalid();
  return result;
}
const limit = 8192;
function invalid(): never {
  throw new Error("Invalid join data");
}

function guarded<T>(read: () => T): T {
  try {
    return read();
  } catch {
    return invalid();
  }
}

function bytes(value: unknown, length?: number) {
  if (typeof value !== "string" || value.length > limit) invalid();
  const raw = Buffer.from(value, "base64url");
  if (
    raw.toString("base64url") !== value ||
    (length !== undefined && raw.length !== length)
  )
    invalid();
  return raw;
}

function address(value: unknown) {
  if (
    typeof value !== "string" ||
    value.includes("%") ||
    value.length > 253 ||
    (isIP(value) === 0 &&
      (/^[0-9.]+$/.test(value) ||
        !value
          .split(".")
          .every((label) =>
            /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label),
          )))
  )
    invalid();
  return value;
}

export const joinName: RegExp = /^[A-Za-z0-9_.-]{1,128}$/;

function peer(value: unknown): JoinPeer {
  const p = validateMeshNodeConfig({ v: 1, peers: [value] }).peers[0];
  if (!p || p.ssh || !joinName.test(p.nodeId)) invalid();
  if (p.lan) address(p.lan.host);
  if (p.tailscale) address(p.tailscale.machine);
  const key = createPublicKey(p.publicKeyPem);
  if (!strongKey(key.export({ format: "jwk" }).x)) invalid();
  const publicKeyPem = key
    .export({ format: "pem", type: "spki" })
    .toString()
    .trim();
  return { ...p, publicKeyPem };
}

function canonical<T>(
  raw: Buffer,
  parse: (value: Record<string, unknown>) => T,
): T {
  if (raw.length > limit) invalid();
  return guarded(() => {
    const value: unknown = JSON.parse(raw.toString());
    if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
    const result = parse(value as Record<string, unknown>);
    if (!raw.equals(Buffer.from(JSON.stringify(result)))) invalid();
    return result;
  });
}

function invite(value: Record<string, unknown>) {
  const { addresses, port, secret } = value;
  if (
    !Array.isArray(addresses) ||
    !addresses.length ||
    addresses.length > 16 ||
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    invalid();
  bytes(secret, 32);
  return {
    inviter: peer(value.inviter),
    addresses: addresses.map(address),
    port,
    secret,
  };
}

export function makeJoinLine(input: JoinInvite): string {
  const data = guarded(() =>
    invite({ ...input, secret: randomBytes(32).toString("base64url") }),
  );
  const line =
    (input.network ? networkVersion : version) +
    "." +
    Buffer.from(JSON.stringify(data)).toString("base64url");
  if (input.network) readJoinLine(line);
  if (line.length > limit) invalid();
  return line;
}

export type OpenJoinInvite = JoinInvite & {
  authenticate(transcript: Buffer): string;
  matches(transcript: Buffer, tag: string): boolean;
};

export function readJoinLine(line: string): OpenJoinInvite {
  if (typeof line !== "string" || line.length > limit) invalid();
  const lan = line.startsWith(networkVersion + ".");
  if (!lan && !line.startsWith(version + "."))
    throw new Error("Unsupported forge-join version");
  const { secret, ...data } = canonical(
    bytes(line.slice(version.length + 1)),
    invite,
  );
  if (lan) {
    const route = endpoint(data.inviter).lan;
    if (
      !route ||
      data.addresses.length !== 1 ||
      route.host !== data.addresses[0] ||
      route.port !== data.port
    )
      invalid();
  }
  const key = bytes(secret, 32);
  const mac = (transcript: Buffer) =>
    createHmac("sha256", key).update(transcript).digest();
  return {
    ...data,
    ...(lan && { network: "lan" as const }),
    authenticate: (transcript: Buffer) => mac(transcript).toString("base64url"),
    matches: (transcript: Buffer, tag: string) =>
      timingSafeEqual(mac(transcript), bytes(tag, 32)),
  };
}

export { peer as canonicalJoinPeer };

export function joinTranscript(
  binding: string,
  inviter: JoinPeer,
  nonce: Buffer,
  body: JoinPeer,
  network?: "lan",
): Buffer {
  bytes(binding, 32);
  if (nonce.length !== 32) invalid();
  return guarded(() => {
    if (network)
      return Buffer.from(
        JSON.stringify([
          networkVersion,
          network,
          binding,
          endpoint(inviter),
          nonce.toString("base64"),
          endpoint(body),
        ]),
      );
    const key = createPublicKey(peer(inviter).publicKeyPem).export({
      format: "der",
      type: "spki",
    });
    return Buffer.from(
      JSON.stringify([
        version,
        binding,
        key.toString("base64"),
        nonce.toString("base64"),
        peer(body),
      ]),
    );
  });
}

export function readJoinClaim(raw: Buffer): JoinClaim {
  return canonical(raw, ({ body, signature, mac }) => ({
    body: peer(body),
    signature: bytes(signature, 64).toString("base64url"),
    mac: bytes(mac, 32).toString("base64url"),
  }));
}

function readGrant(value: unknown): JoinGrant {
  if (!value || typeof value !== "object") invalid();
  const { transcript, publicKeyPem, nodeId, role, time, signature } =
    value as Record<string, unknown>;
  if (typeof time !== "number" || !Number.isSafeInteger(time) || time < 0)
    invalid();
  return {
    transcript: bytes(transcript, 32).toString("base64url"),
    ...peer({ nodeId, role, publicKeyPem }),
    time,
    signature: bytes(signature, 64).toString("base64url"),
  };
}

export function readJoinReply(raw: Buffer): JoinReply {
  return canonical<JoinReply>(raw, ({ status, reason, peer: value, grant }) => {
    if (status === "pending") return { status };
    if (status === "done")
      return { status, peer: peer(value), grant: readGrant(grant) };
    if (
      status === "refused" &&
      (reason === "expired" ||
        reason === "used" ||
        reason === "trusted" ||
        reason === "wrong-code" ||
        reason === "invalid")
    )
      return { status, reason };
    return invalid();
  });
}
