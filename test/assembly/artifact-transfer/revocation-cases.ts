import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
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
import {
  base,
  block,
  duringDownload,
  laptopKey,
  project,
  sideA,
  sideB,
  stateA,
  trustDevices,
} from "./two-devices.ts";

const bytes = randomBytes(4 * MESSAGE_BYTES);
const of = digest(bytes);
const limits = { maxBytes: bytes.length };
const notOffered = /The other device does not offer this artifact/;
const stateB = LocalState.deviceRecords(sideB);

async function sharing(namespace: string) {
  const owner = { namespace, project };
  const shared = sharingProject(join(base, namespace), owner);
  await setGrant(sideA, shared.digest(), sharingGrant);
  const key = randomUUID();
  const held = blockArtifactStore(sideA, owner);
  await held.put(key, bytes, { ...limits, expectedDigest: of });
  const sharer = block(sideA, stateA, namespace, shared.running);
  const reader = block(sideB, stateB, namespace);
  return {
    shared,
    offers: () => sharer.offers(),
    offer: () => sharer.offer(key, of, ["laptop"]),
    fetch: () => reader.fetch(randomUUID(), of, "hub", limits),
  };
}
const stored = () =>
  readdirSync(sideB)
    .filter((name) => name.startsWith("artifact-store-"))
    .flatMap((name) => readdirSync(join(sideB, name)))
    .sort();

const other = await sharing("example.org/other");
await other.offer();
const mine = await sharing("example.org/one");
const { shared } = mine;
const stranger = generateKeyPairSync("ed25519").publicKey;
const cases: readonly [string, () => unknown, () => unknown, boolean][] = [
  [
    "the grant is taken back",
    () => setGrant(sideA, shared.digest(), { admitted: true, effects: [] }),
    () => setGrant(sideA, shared.digest(), sharingGrant),
    true,
  ],
  [
    "the block is removed",
    () => shared.configure({}),
    () => shared.configure({ one: shared.block }),
    true,
  ],
  [
    "a new version waits for approval",
    () => shared.change("2.0.0"),
    () => shared.change("1.0.0"),
    true,
  ],
  [
    "the device is replaced under the same id",
    () => trustDevices({ laptop: stranger }),
    () => trustDevices({ laptop: laptopKey }),
    false,
  ],
];
for (const [name, end, restore, othersKeepWorking] of cases) {
  await mine.offer();
  assert.equal((await mine.fetch()).size, bytes.length, name);
  const before = stored();
  let asked = 0;
  duringDownload(async (count) => {
    asked = count;
    if (count === 3) await end();
  });
  await assert.rejects(mine.fetch, notOffered, name);
  duringDownload();
  assert.equal(asked, 3, name);
  assert.deepEqual(stored(), before, name);
  assert.deepEqual(await mine.offers(), [], name);
  if (othersKeepWorking)
    assert.equal((await other.fetch()).size, bytes.length, name);
  await restore();
}
assert(existsSync(shared.root));
await stateA.close();
await stateB.close();
console.log("done");
