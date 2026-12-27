import { createPublicKey, sign, type KeyObject } from "node:crypto";
export const priorities = {
  "lan-mdns": 10,
  tailscale: 20,
  "iroh-quic": 30,
  "ssh-opentunnel": 40,
  "cf-do-relay": 50,
} as const;
export type MeshTarget =
  | { role: "hub" | "worker"; publicKey: KeyObject }
  | { role: "relay"; publicKey?: never };
export interface MeshChannel {
  encrypted: boolean;
  binding: string;
  prove(nonce: Uint8Array, signal: AbortSignal): Promise<unknown>;
  close(): void | Promise<void>;
}
export interface TransportAdapter<C extends MeshChannel = MeshChannel> {
  readonly kind: keyof typeof priorities;
  probe(
    target: MeshTarget,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<boolean>;
  connect(target: MeshTarget, signal: AbortSignal): Promise<C | undefined>;
}

export type Peer = Exclude<MeshTarget, { role: "relay" }>;
export function meshTranscript(
  peer: Peer,
  binding: string,
  nonce: Uint8Array,
): Buffer {
  return Buffer.from(
    JSON.stringify([
      "forge-mesh-v1",
      peer.role,
      binding,
      peer.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      Buffer.from(nonce).toString("base64"),
    ]),
  );
}
export function meshCallerTranscript(
  caller: Peer & { nodeId: string },
  answeringKey: KeyObject,
  binding: string,
  nonce: Uint8Array,
): Buffer {
  const text = (key: KeyObject) =>
    key.export({ format: "der", type: "spki" }).toString("base64");
  return Buffer.from(
    JSON.stringify([
      "forge-mesh-caller-v1",
      caller.nodeId,
      caller.role,
      binding,
      text(caller.publicKey),
      text(answeringKey),
      Buffer.from(nonce).toString("base64"),
    ]),
  );
}
export function signMeshProof(
  channel: Pick<MeshChannel, "binding">,
  role: Peer["role"],
  privateKey: KeyObject,
  nonce: Uint8Array,
): Buffer {
  if (
    nonce.length !== 32 ||
    !channel.binding.trim() ||
    (role !== "hub" && role !== "worker") ||
    privateKey.asymmetricKeyType !== "ed25519"
  )
    throw new Error("Invalid mesh proof inputs");
  return sign(
    null,
    meshTranscript(
      { role, publicKey: createPublicKey(privateKey) },
      channel.binding,
      nonce,
    ),
    privateKey,
  );
}
