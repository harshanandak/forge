import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { openArtifactRequests } from "../../../src/assembly/artifact-requests.ts";
import {
  createArtifactStoreService,
  FETCH_EFFECT,
  SHARE_EFFECT,
} from "../../../src/assembly/artifact-store-service.ts";
import type { DeviceConnection } from "../../../src/assembly/artifact-transfer/connect.ts";
import type { RunningBlock } from "../../../src/assembly/artifact-transfer/approval.ts";
import { writeMeshNodeConfig } from "../../../src/assembly/mesh-config.ts";
import {
  acceptMeshExchange,
  createMeshExchange,
} from "../../../src/assembly/mesh-exchange.ts";
import { openMesh } from "../../../src/assembly/node-mesh.ts";
import { LocalState } from "../../../src/assembly/state.ts";

export const base = realpathSync.native(mkdtempSync(join(tmpdir(), "share-")));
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
export const project = randomUUID();
export const sideA = join(base, "a");
export const sideB = join(base, "b");
export function trustDevices(devices: Record<string, KeyObject>) {
  const peers = Object.entries(devices).map(([nodeId, key]) => ({
    nodeId,
    role: "worker",
    publicKeyPem: key.export({ format: "pem", type: "spki" }),
  }));
  writeMeshNodeConfig(sideA, { v: 1, peers });
}
export const laptopKey = worker.publicKey;
trustDevices({ laptop: laptopKey });
writeMeshNodeConfig(sideB, { v: 1 });
export const stateA = LocalState.deviceRecords(sideA);
const requests = openArtifactRequests(sideA, stateA);

let onRequest: ((count: number) => unknown) | undefined;
export const duringDownload = (run?: typeof onRequest) => (onRequest = run);
const connect: DeviceConnection = async (_device, over, use) => {
  const [near, far] = duplexPair();
  near.once("close", () => far.destroy());
  far.once("close", () => near.destroy());
  const lookup = () =>
    ({ role: "worker", publicKey: worker.publicKey }) as const;
  const { privateKey } = hub;
  let count = 0;
  const handle: typeof requests.handle = async (request, peer, over) => {
    await onRequest?.(++count);
    return requests.handle(request, peer, over);
  };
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
export const block = (
  deviceRoot: string,
  state: LocalState,
  namespace: string,
  running?: RunningBlock,
) =>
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
      ...(running && { running }),
      openFiles: () => Promise.reject(new Error("no project files here")),
    },
  );
