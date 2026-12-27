import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { openArtifactRequests } from "../../../src/assembly/artifact-requests.ts";
import {
  blockArtifactStore,
  createArtifactStoreService,
  FETCH_EFFECT,
  SHARE_EFFECT,
} from "../../../src/assembly/artifact-store-service.ts";
import type { DeviceConnection } from "../../../src/assembly/artifact-transfer/connect.ts";
import { MESSAGE_BYTES } from "../../../src/assembly/artifact-transfer/format.ts";
import { writeMeshNodeConfig } from "../../../src/assembly/mesh-config.ts";
import {
  acceptMeshExchange,
  createMeshExchange,
} from "../../../src/assembly/mesh-exchange.ts";
import { openMesh } from "../../../src/assembly/node-mesh.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { digest } from "../../../src/core/trust/index.ts";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "share-")));
process.on("exit", () => rmSync(base, { recursive: true, force: true }));
const { signal } = new AbortController();
const hub = generateKeyPairSync("ed25519");
const worker = generateKeyPairSync("ed25519");
const target = { role: "hub", publicKey: hub.publicKey } as const;
const self = {
  nodeId: "laptop",
  role: "worker",
  privateKey: worker.privateKey,
} as const;
const project = randomUUID();
const sideA = join(base, "a");
const sideB = join(base, "b");
writeMeshNodeConfig(sideA, {
  v: 1,
  peers: [
    {
      nodeId: "laptop",
      role: "worker",
      publicKeyPem: worker.publicKey.export({ format: "pem", type: "spki" }),
    },
  ],
});
writeMeshNodeConfig(sideB, { v: 1 });
const stateA = LocalState.deviceRecords(sideA);
const requests = openArtifactRequests(sideA, stateA);

const connect: DeviceConnection = async (_device, over, use) => {
  const [near, far] = duplexPair();
  near.once("close", () => far.destroy());
  far.once("close", () => near.destroy());
  const lookup = () =>
    ({ role: "worker", publicKey: worker.publicKey }) as const;
  const { privateKey } = hub;
  const { handle } = requests;
  const answer = { role: "hub", privateKey, lookup, handle } as const;
  const served = acceptMeshExchange(far, answer, signal, 5000).catch(
    () => undefined,
  );
  const route = {
    kind: "tailscale",
    probe: () => Promise.resolve(true),
    connect: () => createMeshExchange(near, over, 5000),
  } as const;
  try {
    return await openMesh(target, [route], over, async (channel) => {
      await channel.authenticate(self, target, over);
      return await use(channel);
    });
  } finally {
    near.destroy();
    await served;
  }
};
const block = (deviceRoot: string, state: LocalState, namespace: string) =>
  createArtifactStoreService(
    {
      op: "probe.run",
      effects: [SHARE_EFFECT, FETCH_EFFECT, "artifact-store:write"],
      signal,
      deadline: Date.now() + 60_000,
      processContainment: "supervised",
    },
    {
      deviceRoot,
      namespace,
      project,
      state,
      connect,
      openFiles: () => Promise.reject(new Error("no project files here")),
    },
  );

const one = "example.org/one";
const owner = block(sideA, stateA, one);
const stranger = block(sideA, stateA, "example.org/two");
const reader = block(sideB, LocalState.deviceRecords(sideB), one);
const bytes = randomBytes(2 * MESSAGE_BYTES);
const of = digest(bytes);
const limits = { maxBytes: bytes.length };
const key = randomUUID();
const held = blockArtifactStore(sideA, { namespace: one, project });
await held.put(key, bytes, { ...limits, expectedDigest: of });
const fetched = () => reader.fetch(of, "hub", limits);
const notHeld = /This device has no undamaged copy/;
const notOffered = /The other device does not offer this artifact/;

await assert.rejects(fetched, notOffered);
await owner.offer(key, of, ["laptop"]);
await assert.rejects(stranger.offer(key, of, ["laptop"]), notHeld);
assert.deepEqual(await stranger.offers(), []);
assert.equal(await stranger.withdraw(of), false);

const copy = await fetched();
assert.equal(copy.size, bytes.length);
const received = blockArtifactStore(sideB, { namespace: one, project });
assert(bytes.equals((await received.get(copy.key, limits)).body));

assert.equal(await owner.withdraw(of), true);
await assert.rejects(fetched, notOffered);
await stateA.close();
console.log("done");
