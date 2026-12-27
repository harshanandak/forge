import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { blockArtifactStore } from "../../../src/assembly/artifact-store-service.ts";
import { MESSAGE_BYTES } from "../../../src/assembly/artifact-transfer/format.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { digest } from "../../../src/core/trust/index.ts";
import {
  setGrant,
  sharingGrant,
  sharingProject,
} from "../../fixtures/sharing-project.ts";
import { base, block, project, sideA, sideB, stateA } from "./two-devices.ts";

const one = "example.org/one";
const start = async (namespace: string) => {
  const shared = sharingProject(join(base, namespace), { namespace, project });
  await setGrant(sideA, shared.digest(), sharingGrant);
  return block(sideA, stateA, namespace, shared.running);
};
const owner = await start(one);
const stranger = await start("example.org/two");
const reader = block(sideB, LocalState.deviceRecords(sideB), one);
const bytes = randomBytes(2 * MESSAGE_BYTES);
const of = digest(bytes);
const limits = { maxBytes: bytes.length };
const key = randomUUID();
const held = blockArtifactStore(sideA, { namespace: one, project });
await held.put(key, bytes, { ...limits, expectedDigest: of });
const fetched = () => reader.fetch(randomUUID(), of, "hub", limits);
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
