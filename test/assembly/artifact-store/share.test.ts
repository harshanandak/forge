import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  blockArtifactStore,
  createArtifactStoreService,
  SHARE_EFFECT,
  type ArtifactStoreService,
} from "../../../src/assembly/artifact-store-service.ts";
import { writeMeshNodeConfig } from "../../../src/assembly/mesh-config.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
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
  base = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "artifact-share-")),
  );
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
  fs.rmSync(base, { recursive: true, force: true });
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

type Hooks = Record<"withdrawn" | "unlinking" | "unlinked", () => void>;
async function hooked<T>(
  hooks: Partial<Hooks>,
  work: () => Promise<T>,
): Promise<T> {
  const removeRecord = Reflect.get(StateOwner.prototype, "delete");
  const unlink = fs.unlinkSync;
  const spies = [
    spyOn(StateOwner.prototype, "delete").mockImplementation(function (
      this: StateOwner,
      ...args
    ) {
      const done = removeRecord.apply(this, args);
      hooks.withdrawn?.();
      return done;
    }),
    spyOn(fs, "unlinkSync").mockImplementation((path) => {
      const mine = basename(String(path)) === key;
      if (mine) hooks.unlinking?.();
      unlink(path);
      if (mine) hooks.unlinked?.();
    }),
  ];
  try {
    return await work();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}
const records = `~copy/artifact-offers/${createHash("sha256")
  .update(JSON.stringify([mine.namespace, mine.project]))
  .digest("hex")}`;
const offerRows = () => state.current!.list(records);
const offerAgain = (row: ReturnType<typeof offerRows>[number]) =>
  void state.current!.put(
    records,
    row.key,
    row.value,
    { kind: "agent", id: "other" },
    { expectRevision: 0 },
  );
const disk = (): never => {
  throw Object.assign(new Error("disk"), { code: "EIO" });
};
async function savedOffer() {
  await service().offer(key, of, ["laptop"]);
  const lease = await state.acquire(false);
  try {
    return offerRows()[0]!;
  } finally {
    await lease.close();
  }
}
function stoppable(stop: "cancel" | "deadline") {
  const cancel = new AbortController();
  let now = 0;
  return {
    now: () => (stop === "cancel" ? cancel.abort() : void (now = 2)),
    code: stop === "cancel" ? "SERVICE_EXPIRED" : "INVOCATION_TIMEOUT",
    scope: { signal: cancel.signal, deadline: 1, deadlineNow: () => now },
  };
}
function stopWhileAcquiring(stopped: ReturnType<typeof stoppable>) {
  const acquire: typeof state.acquire = async (write, signal) => {
    const lease = await state.acquire(write, signal);
    stopped.now();
    return lease;
  };
  return service({ state: { acquire } }, stopped.scope);
}
async function expectGoneAndNotSharedWhenStoredAgain() {
  expect(await store().stat(key)).toBeUndefined();
  await store().put(key, bytes, { expectedDigest: of, maxBytes: 100 });
  expect(await service().offers()).toEqual([]);
}

test("a deadline during the byte read leaves no offer before the abort timer fires", async () => {
  const stopped = stoppable("deadline");
  const pending = service({}, stopped.scope).offer(key, of, ["phone"]);
  stopped.now();
  const result = await failure(pending);
  expect(stopped.scope.signal.aborted).toBe(false);
  expect(await service().offers()).toEqual([]);
  expect(result).toMatchObject({ code: stopped.code });
}, 20_000);

for (const action of ["offer", "withdraw"] as const) {
  const change = (block: ArtifactStoreService) =>
    action === "offer" ? block.offer(key, of, ["phone"]) : block.withdraw(of);

  test(`a deadline waiting for device records prevents ${action} before the abort timer fires`, async () => {
    const original = await service().offer(key, of, ["laptop"]);
    const stopped = stoppable("deadline");
    const result = await failure(change(stopWhileAcquiring(stopped)));
    expect(stopped.scope.signal.aborted).toBe(false);
    expect(await service().offers()).toEqual([original]);
    expect(result).toMatchObject({ code: stopped.code });
  }, 20_000);

  test(`a deadline on a revision retry prevents ${action} from overwriting another writer`, async () => {
    const original = await service().offer(key, of, ["laptop"]);
    const stopped = stoppable("deadline");
    const raced = spyOn(StateOwner.prototype, "get");
    raced.mockImplementationOnce(function (this: StateOwner, ...args) {
      const row = this.list(...args)[0]!;
      const actor = { kind: "agent", id: "other" } as const;
      this.put(...args, row.value, actor, { expectRevision: row.revision });
      return row;
    });
    raced.mockImplementationOnce(function (this: StateOwner, ...args) {
      stopped.now();
      return this.list(...args)[0]!;
    });
    try {
      const result = await failure(change(service({}, stopped.scope)));
      expect(stopped.scope.signal.aborted).toBe(false);
      expect(await service().offers()).toEqual([original]);
      expect(result).toMatchObject({ code: stopped.code });
    } finally {
      raced.mockRestore();
    }
  }, 20_000);
}

test("a deadline entering the write transaction keeps both devices on a partial withdrawal", async () => {
  const original = await service().offer(key, of, ["laptop", "phone"]);
  const stopped = stoppable("deadline");
  const put = Reflect.get(StateOwner.prototype, "put");
  const write = spyOn(StateOwner.prototype, "put");
  write.mockImplementationOnce(function (this: StateOwner, ...args) {
    stopped.now();
    return put.apply(this, args);
  });
  try {
    const block = service({}, stopped.scope);
    const result = await failure(block.withdraw(of, "phone"));
    expect(stopped.scope.signal.aborted).toBe(false);
    expect(await service().offers()).toEqual([original]);
    expect(result).toMatchObject({ code: stopped.code });
  } finally {
    write.mockRestore();
  }
}, 20_000);

for (const stop of ["cancel", "deadline"] as const) {
  test(`a ${stop} before the offers are withdrawn keeps the file and its offers`, async () => {
    await savedOffer();
    const stopped = stoppable(stop);
    const block = stopWhileAcquiring(stopped);
    expect(await failure(block.delete(key))).toMatchObject({
      code: stopped.code,
    });
    expect(await store().stat(key)).toMatchObject({ size: bytes.length });
    expect(await service().offers()).toHaveLength(1);
  }, 20_000);

  test(`a ${stop} after the offers are withdrawn still deletes the file`, async () => {
    await savedOffer();
    const stopped = stoppable(stop);
    const block = service({}, stopped.scope);
    expect(
      await hooked({ withdrawn: stopped.now }, () => block.delete(key)),
    ).toBe(true);
    await expectGoneAndNotSharedWhenStoredAgain();
  }, 20_000);

  test(`a ${stop} after the file is deleted still withdraws an offer made meanwhile`, async () => {
    const row = await savedOffer();
    const stopped = stoppable(stop);
    const block = service({}, stopped.scope);
    const unlinked = () => {
      offerAgain(row);
      stopped.now();
    };
    expect(await hooked({ unlinked }, () => block.delete(key))).toBe(true);
    await expectGoneAndNotSharedWhenStoredAgain();
  }, 20_000);

  test(`a disk error during a delete reports the ended sharing, also after a ${stop}`, async () => {
    await savedOffer();
    const stopped = stoppable(stop);
    const block = service({}, stopped.scope);
    const unlinking = () => {
      stopped.now();
      disk();
    };
    expect(
      await failure(hooked({ unlinking }, () => block.delete(key))),
    ).toMatchObject({
      code: "UNAVAILABLE",
      message: expect.stringContaining(
        "no longer offered to other devices",
      ) as string,
    });
    expect(await store().stat(key)).toMatchObject({ size: bytes.length });
    expect(await service().offers()).toEqual([]);
  }, 20_000);
}

test("the offers are gone before the file is, so a crash in between shares nothing", async () => {
  await savedOffer();
  let left: number | undefined;
  const unlinking = () => {
    left = offerRows().length;
  };
  expect(await hooked({ unlinking }, () => service().delete(key))).toBe(true);
  expect(left).toBe(0);
}, 20_000);

test("a disk error after the file is gone still withdraws an offer made meanwhile", async () => {
  const row = await savedOffer();
  const unlinked = () => {
    offerAgain(row);
    disk();
  };
  expect(
    await failure(hooked({ unlinked }, () => service().delete(key))),
  ).toMatchObject({ code: "UNAVAILABLE" });
  await expectGoneAndNotSharedWhenStoredAgain();
}, 20_000);

test("a disk error while deleting a file that was never offered does not mention offers", async () => {
  expect(
    await failure(hooked({ unlinking: disk }, () => service().delete(key))),
  ).toMatchObject({
    code: "UNAVAILABLE",
    message: "The artifact store on this device failed",
  });
}, 20_000);

test("closing the device records waits for a delete that has started", async () => {
  await savedOffer();
  let closing: Promise<void> | undefined;
  const withdrawn = () => {
    closing = state.close();
  };
  expect(await hooked({ withdrawn }, () => service().delete(key))).toBe(true);
  await closing;
  state = LocalState.deviceRecords(deviceRoot);
  await expectGoneAndNotSharedWhenStoredAgain();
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
