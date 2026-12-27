import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  blockArtifactStore,
  createArtifactStoreService,
  deviceArtifactOffers,
  SHARE_EFFECT,
  type ArtifactStoreService,
} from "../../../src/assembly/artifact-store-service.ts";
import { offerSource } from "../../../src/assembly/artifact-transfer/approval.ts";
import { writeMeshNodeConfig } from "../../../src/assembly/mesh-config.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { digest } from "../../../src/core/trust/index.ts";
import {
  setGrant,
  sharingGrant,
  sharingProject,
} from "../../fixtures/sharing-project.ts";

const effects = [SHARE_EFFECT, "artifact-store:write"];
const mine = { namespace: "example.org/one", project: randomUUID() };
const others = [
  { ...mine, namespace: "example.org/two" },
  { ...mine, project: randomUUID() },
];
const bytes = Buffer.from("shared");
const of = digest(bytes);
const { publicKey } = generateKeyPairSync("ed25519");
const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
const key = randomUUID();
let base: string;
let deviceRoot: string;
let state: LocalState;
let running: ReturnType<typeof sharingProject>["running"];

beforeEach(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "artifact-share-")));
  deviceRoot = join(base, "device");
  writeMeshNodeConfig(deviceRoot, {
    v: 1,
    peers: ["laptop", "phone"].map((nodeId) => ({
      nodeId,
      role: "worker",
      publicKeyPem,
    })),
  });
  state = LocalState.deviceRecords(deviceRoot);
  const shared = sharingProject(join(base, "project"), mine);
  await setGrant(deviceRoot, shared.digest(), sharingGrant);
  running = shared.running;
  await store().put(key, bytes, { expectedDigest: of, maxBytes: 100 });
});
afterEach(async () => {
  await state.close();
  rmSync(base, { recursive: true, force: true });
});
const store = () => blockArtifactStore(deviceRoot, mine);
function service(
  owner: Partial<Parameters<typeof createArtifactStoreService>[1]> = {},
  scope: Partial<Parameters<typeof createArtifactStoreService>[0]> = {},
): ArtifactStoreService {
  return createArtifactStoreService(
    {
      op: "probe.run",
      effects,
      signal: new AbortController().signal,
      deadline: Date.now() + 60_000,
      processContainment: "supervised",
      ...scope,
    },
    {
      deviceRoot,
      ...mine,
      state,
      running,
      openFiles: () => Promise.reject(new Error("no project files here")),
      ...owner,
    },
  );
}
const failure = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => {
      if (!(error instanceof ForgeFailure)) throw error;
      return error.error;
    },
  );

test("a block offers its artifact, lists it and withdraws it", async () => {
  const offer = { digest: of, key, size: bytes.length, devices: ["laptop"] };
  expect(await service().offer(key, of, ["laptop"])).toEqual(offer);
  await service().offer(key, of, ["phone"]);
  expect(await service().withdraw(of, "phone")).toBe(true);
  expect(await service().offers()).toEqual([offer]);
  expect(await service().withdraw(of)).toBe(true);
  expect(await service().offers()).toEqual([]);
}, 20_000);

test("offering, withdrawing and listing each need the sharing effect", async () => {
  const block = service({}, { effects: ["artifact-store:write"] });
  for (const work of [
    () => block.offer(key, of, ["laptop"]),
    () => block.withdraw(of),
    () => block.offers(),
  ])
    expect(await failure(work())).toMatchObject({
      code: "EFFECT_UNDECLARED",
      message: `This artifact store method requires ${SHARE_EFFECT}`,
    });
}, 20_000);

test("another block or project cannot offer, list or withdraw the artifact", async () => {
  await service().offer(key, of, ["laptop"]);
  for (const [index, other] of others.entries()) {
    const own = sharingProject(join(base, `other-${index}`), other);
    await setGrant(deviceRoot, own.digest(), sharingGrant);
    const block = service({ ...other, running: own.running });
    expect(await failure(block.offer(key, of, ["phone"]))).toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(await block.offers()).toEqual([]);
    expect(await block.withdraw(of)).toBe(false);
    expect(await block.delete(key)).toBe(false);
  }
  expect(await service().offers()).toMatchObject([{ devices: ["laptop"] }]);
}, 20_000);

test("a device this one does not know is refused by name and nobody gets the offer", async () => {
  const refused = await failure(service().offer(key, of, ["laptop", "lptop"]));
  expect(refused).toEqual({
    code: "INPUT_INVALID",
    message:
      'This device does not know a device named "lptop", so nothing was offered',
    retry: "never",
  });
  expect(await service().offers()).toEqual([]);
}, 20_000);

test("deleting an artifact withdraws its offers without the sharing effect", async () => {
  const other = Buffer.from("other");
  const kept = randomUUID();
  await store().put(kept, other, {
    expectedDigest: digest(other),
    maxBytes: 100,
  });
  await service().offer(key, of, ["laptop"]);
  await service().offer(kept, digest(other), ["laptop"]);
  const block = service({}, { effects: ["artifact-store:write"] });
  expect(await block.delete(key)).toBe(true);
  expect(await service().offers()).toMatchObject([{ key: kept }]);
}, 20_000);

test("offers are withdrawn while the bytes still exist, so a failed removal leaves none", async () => {
  await service().offer(key, of, ["laptop"]);
  let held: unknown;
  const block = service({
    state: {
      async acquire(write, signal) {
        if (write) held = await store().stat(key);
        return state.acquire(write, signal);
      },
    },
  });
  expect(await block.delete(key)).toBe(true);
  expect(held).toMatchObject({ size: bytes.length });
  expect(await service().offers()).toEqual([]);
}, 20_000);

test("an offer made while the artifact is being deleted does not stay behind", async () => {
  let raced = false;
  const block = service({
    state: {
      async acquire(write, signal) {
        const lease = await state.acquire(write, signal);
        const close = async () => {
          await lease.close();
          if (raced) return;
          raced = true;
          await deviceArtifactOffers(deviceRoot, state)
            .forBlock(mine, new AbortController().signal, offerSource(running))
            .offer(of, key, ["laptop"]);
        };
        return { ...lease, close };
      },
    },
  });
  expect(await block.delete(key)).toBe(true);
  expect(raced).toBe(true);
  expect(await service().offers()).toEqual([]);
}, 20_000);

test("a cancelled invocation changes no offer", async () => {
  await service().offer(key, of, ["laptop"]);
  const cancel = new AbortController();
  const waiting: typeof state.acquire = (write, signal) => {
    cancel.abort();
    return state.acquire(write, signal);
  };
  const block = service(
    { state: { acquire: waiting } },
    { signal: cancel.signal },
  );
  expect(await failure(block.withdraw(of))).toMatchObject({
    code: "SERVICE_EXPIRED",
  });
  expect(await service().offers()).toHaveLength(1);
}, 20_000);
