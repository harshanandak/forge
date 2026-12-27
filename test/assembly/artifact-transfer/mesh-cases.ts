import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { privateArtifactStore } from "../../../src/assembly/artifact-folder.ts";
import { answerArtifactRequests } from "../../../src/assembly/artifact-transfer/answer.ts";
import { fetchArtifact } from "../../../src/assembly/artifact-transfer/fetch.ts";
import { ARTIFACT_BYTES } from "../../../src/assembly/artifact-transfer/format.ts";
import {
  createArtifactOffers,
  deviceKey,
} from "../../../src/assembly/artifact-transfer/offers.ts";
import {
  acceptMeshExchange,
  createMeshExchange,
} from "../../../src/assembly/mesh-exchange.ts";
import { openMesh } from "../../../src/assembly/node-mesh.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { digest } from "../../../src/core/trust/index.ts";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "transfer-")));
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
const holder = privateArtifactStore(join(base, "holder"));
const receiver = privateArtifactStore(join(base, "receiver"));
const received = () => readdirSync(join(base, "receiver")).sort();

const bytes = randomBytes(ARTIFACT_BYTES);
const asked = {
  namespace: "example.org/one",
  project: randomUUID(),
  digest: digest(bytes),
};
const options = { maxBytes: ARTIFACT_BYTES, expectedDigest: asked.digest };
const key = randomUUID();
await holder.put(key, bytes, options);

const offers = createArtifactOffers(
  LocalState.deviceRecords(join(base, "records")),
  () => holder,
  {
    deviceKeys: () => new Map([["laptop", deviceKey(worker.publicKey)]]),
    approvedSince: () => Promise.resolve(1),
  },
);
const mine = offers.forBlock(asked, signal, {
  root: base,
  block: "one",
});
await mine.offer(asked.digest, key, ["laptop"]);
const answer = answerArtifactRequests(offers.lookup);

async function download(onPiece: (count: number, cut: () => void) => unknown) {
  const [near, far] = duplexPair();
  near.once("close", () => far.destroy());
  far.once("close", () => near.destroy());
  let count = 0;
  const served = acceptMeshExchange(
    far,
    {
      role: "hub",
      privateKey: hub.privateKey,
      lookup: () => ({ role: "worker", publicKey: worker.publicKey }),
      async handle(request, peer, over) {
        await onPiece(++count, () => far.destroy());
        return answer(request, peer, over);
      },
    },
    signal,
    5000,
  ).catch(() => undefined);
  try {
    return await openMesh(
      target,
      [
        {
          kind: "tailscale",
          probe: () => Promise.resolve(true),
          connect: () => createMeshExchange(near, signal, 5000),
        },
      ],
      signal,
      async (channel) => {
        await channel.authenticate(self, target, signal);
        const refuseSecrets = () =>
          Promise.resolve({ scanned: false, personalData: false });
        return await fetchArtifact(
          {
            ...asked,
            key: randomUUID(),
            exchange: (request, over) => channel.exchange(request, over),
            store: receiver,
            refuseSecrets,
          },
          signal,
        ).catch((error: unknown) => error as Error);
      },
    ).catch((error: unknown) => error as Error);
  } finally {
    near.destroy();
    await served;
  }
}

const outcome = (result: Awaited<ReturnType<typeof download>>) =>
  result instanceof Error ? result.message : "stored";

const whole = await download(() => undefined);
assert("key" in whole, outcome(whole));
const { body } = await receiver.get(whole.key, options);
assert(bytes.equals(body));
assert.deepEqual(received(), [whole.key]);

let pieces = 0;
const withdrawn = await download(async (count) => {
  pieces = count;
  if (count === 5) await mine.withdraw(asked.digest, "laptop");
});
assert.match(outcome(withdrawn), /does not offer this artifact/);
assert.equal(pieces, 5);
assert.deepEqual(received(), [whole.key]);

await mine.offer(asked.digest, key, ["laptop"]);
const lost = await download((count, cut) => count === 5 && cut());
assert.match(outcome(lost), /connection to the other device was lost/);
assert.deepEqual(received(), [whole.key]);
console.log("done");
