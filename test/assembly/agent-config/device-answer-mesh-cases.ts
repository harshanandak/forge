import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { duplexPair } from "node:stream";
import { answerSetupPulls } from "../../../src/assembly/agent-config/device-answer.ts";
import {
  acceptMeshExchange,
  createMeshExchange,
} from "../../../src/assembly/mesh-exchange.ts";
import { openMesh } from "../../../src/assembly/node-mesh.ts";
import { world } from "./device-transfer-fixture.ts";

const hub = generateKeyPairSync("ed25519");
const worker = generateKeyPairSync("ed25519");
const target = { role: "hub", publicKey: hub.publicKey } as const;
const self = {
  nodeId: "laptop",
  role: "worker",
  privateKey: worker.privateKey,
} as const;
const { signal } = new AbortController();
const w = world();

async function pull(allowed: readonly string[]) {
  const [near, far] = duplexPair();
  near.once("close", () => far.destroy());
  far.once("close", () => near.destroy());
  const served = acceptMeshExchange(
    far,
    {
      role: "hub",
      privateKey: hub.privateKey,
      lookup: (nodeId) =>
        nodeId === "laptop"
          ? { role: "worker", publicKey: worker.publicKey }
          : undefined,
      handle: answerSetupPulls({ root: w.desk.root, allowed: () => allowed }),
    },
    signal,
    1000,
  );
  const pulled = await openMesh(
    target,
    [
      {
        kind: "tailscale",
        probe: () => Promise.resolve(true),
        connect: () => createMeshExchange(near, signal, 1000),
      },
    ],
    signal,
    async (channel) => {
      await channel.authenticate(self, target, signal);
      return w.laptop.pull((request, over) => channel.exchange(request, over));
    },
  );
  await served;
  return pulled;
}

try {
  const after = w.desk.commit(
    randomBytes(1_500_000).toString("base64"),
    "notes.txt",
  );
  const refused = await pull(["someone-else"]);
  assert("message" in refused && /not allowed/.test(refused.message));
  assert.deepEqual(await pull(["laptop"]), {
    before: null,
    after,
    changed: true,
  });
  assert.deepEqual(w.leftovers(), []);
} finally {
  w[Symbol.dispose]();
}
