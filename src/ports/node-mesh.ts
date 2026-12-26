import type { KeyObject } from "node:crypto";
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
  prove(challenge: Uint8Array, signal: AbortSignal): Promise<unknown>;
  close(): void;
}
export interface TransportAdapter<C extends MeshChannel = MeshChannel> {
  readonly kind: keyof typeof priorities;
  readonly priority: number;
  probe(
    target: MeshTarget,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<boolean>;
  connect(target: MeshTarget, signal: AbortSignal): Promise<C | undefined>;
}
