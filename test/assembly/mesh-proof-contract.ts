import assert from "node:assert/strict";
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
export type Factory = (
  peer: Exclude<MeshTarget, { role: "relay" }>,
  privateKey: KeyObject,
) => TransportAdapter;
export async function checkMeshProof(factory: Factory, role: "hub" | "worker") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const peer = { role, publicKey };
  const adapter = factory(peer, privateKey);
  const { signal } = new AbortController();
  assert.equal(await adapter.probe(peer, 1500, signal), true);
  const channel = await adapter.connect(peer, signal);
  if (!channel) throw new Error("missing channel");
  try {
    assert.equal(channel.encrypted, true);
    assert.notEqual(channel.binding.trim(), "");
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
    assert.equal(valid(publicKey, nonce), true);
    assert.equal(valid(publicKey, randomBytes(32)), false);
    assert.equal(valid(generateKeyPairSync("ed25519").publicKey, nonce), false);
  } finally {
    await channel.close();
  }
}
