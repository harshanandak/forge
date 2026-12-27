import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { openArtifactRequests } from "../../../src/assembly/artifact-requests.ts";
import type { DeviceConnection } from "../../../src/assembly/artifact-transfer/connect.ts";
import { MESSAGE_BYTES } from "../../../src/assembly/artifact-transfer/format.ts";
import { writeMeshNodeConfig } from "../../../src/assembly/mesh-config.ts";
import {
  acceptMeshExchange,
  createMeshExchange,
} from "../../../src/assembly/mesh-exchange.ts";
import { openMesh } from "../../../src/assembly/node-mesh.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { installedDevice, printed } from "./share-device.ts";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "round-trip-")));
process.on("exit", () => rmSync(base, { recursive: true, force: true }));
const { signal } = new AbortController();
const hub = generateKeyPairSync("ed25519");
const worker = generateKeyPairSync("ed25519");
const target = { role: "hub", publicKey: hub.publicKey } as const;
const publicKeyPem = worker.publicKey.export({ format: "pem", type: "spki" });
const sharing = join(base, "desktop", "device");
const records = LocalState.deviceRecords(sharing);
const requests = openArtifactRequests(sharing, records);
let connections = 0;
let cutAt = Infinity;

const connectAs =
  (nodeId: string): DeviceConnection =>
  async (_device, over, use) => {
    connections++;
    const [near, far] = duplexPair();
    near.once("close", () => far.destroy());
    far.once("close", () => near.destroy());
    let pieces = 0;
    const served = acceptMeshExchange(
      far,
      {
        role: "hub",
        privateKey: hub.privateKey,
        lookup: () => ({ role: "worker", publicKey: worker.publicKey }),
        handle(request, peer, during) {
          if (++pieces === cutAt) far.destroy();
          return requests.handle(request, peer, during);
        },
      },
      signal,
      5000,
    ).catch(() => undefined);
    const route = {
      kind: "tailscale",
      probe: () => Promise.resolve(true),
      connect: () => createMeshExchange(near, over, 5000),
    } as const;
    const self = {
      nodeId,
      role: "worker",
      privateKey: worker.privateKey,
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

const id = randomUUID();
const desktop = await installedDevice(join(base, "desktop"), id);
const [laptop, phone] = await Promise.all(
  ["laptop", "phone"].map((name) =>
    installedDevice(join(base, name), id, connectAs(name)),
  ),
);
assert(laptop && phone);
writeMeshNodeConfig(desktop.deviceRoot, {
  v: 1,
  peers: [{ nodeId: "laptop", role: "worker", publicKeyPem }],
});

const bytes = randomBytes(2 * MESSAGE_BYTES);
desktop.write("shot one.png", bytes);
const { artifact } = await desktop.ok("artifact", "put", "shot one.png");
const offer = ["artifact", "offer", artifact.id, "--to", "laptop"];
const { command } = await desktop.ok(...offer, "--from", "desktop");
const fetch = printed(command);

const notOffered = /The other device does not offer this artifact/;
assert.match(await phone.refused(...fetch), notOffered);

cutAt = 2;
assert.match(await laptop.refused(...fetch), /connection .* was lost/);
cutAt = Infinity;
for (const device of [phone, laptop]) {
  assert.deepEqual(device.stored(), []);
  assert.deepEqual(await device.rows(), []);
}

const copy = await laptop.ok(...fetch);
assert.equal(copy.created, true);
assert.equal(copy.artifact.name, "shot one.png");
assert.equal(copy.artifact.mediaType, "image/png");
assert.equal(copy.artifact.digest, artifact.digest);
await laptop.ok("artifact", "get", copy.artifact.id, "copy.png");
assert(bytes.equals(laptop.read("copy.png")));

connections = 0;
const again = await laptop.ok(...fetch);
assert.equal(again.created, false);
assert.deepEqual(again.artifact, copy.artifact);
assert.equal(connections, 0);
assert.equal(laptop.stored().length, 1);

await laptop.ok("artifact", "delete", copy.artifact.id);
assert.deepEqual(laptop.stored(), []);
await desktop.ok("artifact", "withdraw", artifact.id);
assert.match(await laptop.refused(...fetch), notOffered);
assert.deepEqual(await laptop.rows(), []);
requests.close();
await records.close();
console.log("done");
