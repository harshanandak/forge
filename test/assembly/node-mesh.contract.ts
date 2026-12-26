import { test, expect } from "bun:test";
import {
  generateKeyPairSync,
  randomBytes,
  verify,
  type KeyObject,
} from "node:crypto";
import {
  meshTranscript,
  type TransportAdapter,
  type MeshTarget,
} from "../../src/ports/node-mesh.ts";
export function meshContract(
  factory: (
    peer: Exclude<MeshTarget, { role: "relay" }>,
    privateKey: KeyObject,
  ) => TransportAdapter,
) {
  for (const role of ["worker", "hub"] as const)
    test(
      role +
        " adapter proves the local encrypted binding, role, public key and nonce",
      async () => {
        const { publicKey, privateKey } = generateKeyPairSync("ed25519");
        const peer = { role, publicKey };
        const adapter = factory(peer, privateKey);
        const { signal } = new AbortController();
        expect(await adapter.probe(peer, 100, signal)).toBe(true);
        const channel = await adapter.connect(peer, signal);
        if (!channel) throw new Error("missing channel");
        try {
          expect(channel.encrypted).toBe(true);
          expect(channel.binding.trim()).not.toBe("");
          const nonce = randomBytes(32);
          const proof = await channel.prove(nonce, signal);
          if (!(proof instanceof Uint8Array)) throw new Error("missing proof");
          const valid = (key: KeyObject, bytes: Uint8Array) =>
            verify(
              null,
              meshTranscript({ role, publicKey: key }, channel.binding, bytes),
              publicKey,
              proof,
            );
          expect(valid(publicKey, nonce)).toBe(true);
          expect(valid(publicKey, randomBytes(32))).toBe(false);
          expect(valid(generateKeyPairSync("ed25519").publicKey, nonce)).toBe(
            false,
          );
        } finally {
          await channel.close();
        }
      },
    );
}
