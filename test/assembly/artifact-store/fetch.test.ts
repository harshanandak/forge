import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as folder from "../../../src/assembly/artifact-folder.ts";
import { openArtifactRequests } from "../../../src/assembly/artifact-requests.ts";
import {
  blockArtifactStore,
  createArtifactStoreService,
  deviceArtifactOffers,
  FETCH_EFFECT,
} from "../../../src/assembly/artifact-store-service.ts";
import { offerSource } from "../../../src/assembly/artifact-transfer/approval.ts";
import type { DeviceConnection } from "../../../src/assembly/artifact-transfer/connect.ts";
import {
  ARTIFACT_BYTES,
  writePiece,
  writeRequest,
} from "../../../src/assembly/artifact-transfer/format.ts";
import { connectTrusted } from "../../../src/assembly/mesh-commands.ts";
import { meshIdentity } from "../../../src/assembly/mesh-identity.ts";
import { writeMeshNodeConfig } from "../../../src/assembly/mesh-config.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { digest } from "../../../src/core/trust/index.ts";
import { BlobError } from "../../../src/ports/artifact-store.ts";
import {
  setGrant,
  sharingGrant,
  sharingProject,
} from "../../fixtures/sharing-project.ts";

test("cancellation during connector close reports the key if removal fails", async () => {
  const cancel = new AbortController();
  const store = blockArtifactStore(deviceRoot, mine);
  const open = spyOn(folder, "privateArtifactStore").mockReturnValue({
    ...store,
    delete: () => Promise.reject(new Error("cannot remove copy")),
  });
  const connect: DeviceConnection = async (...args) => {
    const saved = await holding(bytes)(...args);
    cancel.abort();
    return saved;
  };
  try {
    const block = service(connect, { signal: cancel.signal });
    const error = await failure(block.fetch(of, "hub", limits));
    const keys = stored();
    expect(keys).toHaveLength(1);
    expect(error).toEqual({
      code: "SERVICE_EXPIRED",
      message: `Invocation was cancelled. An unused copy may remain on this device under the key ${keys[0]}.`,
      retry: "never",
    });
  } finally {
    open.mockRestore();
  }
}, 20_000);

const effects = [FETCH_EFFECT, "artifact-store:write"];
const mine = { namespace: "example.org/one", project: randomUUID() };
const bytes = Buffer.from("mail someone@example.com");
const of = digest(bytes);
const limits = { maxBytes: 100 };
const { signal } = new AbortController();
const { publicKey } = generateKeyPairSync("ed25519");
const laptop = { nodeId: "laptop", role: "worker", publicKey } as const;
let base: string;
let deviceRoot: string;
let state: LocalState;

beforeEach(() => {
  base = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "artifact-fetch-")),
  );
  deviceRoot = join(base, "device");
  writeMeshNodeConfig(deviceRoot, { v: 1 });
  state = LocalState.deviceRecords(deviceRoot);
});
afterEach(async () => {
  await state.close();
  fs.rmSync(base, { recursive: true, force: true });
});
const holding =
  (body: Uint8Array, cut = false): DeviceConnection =>
  (_device, _signal, use) =>
    use({
      exchange: (request) => {
        const at = Number(Buffer.from(request).toString().split(" ").at(-1));
        if (cut && at > 0) return Promise.reject(new Error("cut"));
        return Promise.resolve(writePiece(digest(body), body, at));
      },
    });
const service = (
  connect?: DeviceConnection,
  scope: Partial<Parameters<typeof createArtifactStoreService>[0]> = {},
) =>
  createArtifactStoreService(
    {
      op: "probe.run",
      effects,
      signal,
      deadline: Date.now() + 60_000,
      processContainment: "supervised",
      ...scope,
    },
    {
      deviceRoot,
      ...mine,
      state,
      connect,
      openFiles: () => Promise.reject(new Error("no project files here")),
    },
  );
const failure = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => {
      if (!(error instanceof ForgeFailure)) throw error;
      return error.error;
    },
  );
const stored = () =>
  fs
    .readdirSync(deviceRoot)
    .filter((name) => name.startsWith("artifact-store"))
    .flatMap((name) => fs.readdirSync(join(deviceRoot, name)));

test("a fetched artifact is checked and lands in the block's own store", async () => {
  const fetched = await service(holding(bytes)).fetch(of, "hub", limits);
  expect(fetched).toEqual({
    key: fetched.key,
    digest: of,
    size: bytes.length,
    scanned: true,
    personalData: true,
  });
  const { body } = await blockArtifactStore(deviceRoot, mine).get(
    fetched.key,
    limits,
  );
  expect(Buffer.from(body)).toEqual(bytes);
}, 20_000);

test("fetching needs both the contact and the store effect, and never connects without them", async () => {
  let connected = 0;
  const connect: DeviceConnection = (...args) => {
    connected++;
    return holding(bytes)(...args);
  };
  for (const missing of effects) {
    const left = effects.filter((effect) => effect !== missing);
    const block = service(connect, { effects: left });
    expect(await failure(block.fetch(of, "hub", limits))).toMatchObject({
      code: "EFFECT_UNDECLARED",
      message: `This artifact store method requires ${missing}`,
    });
  }
  expect(connected).toBe(0);
}, 20_000);

const mismatch = new ForgeFailure({
  code: "PEER_IDENTITY_MISMATCH",
  message: "Peer identity mismatch",
  retry: "never",
});
const secret = Buffer.from(`key = "ghp_${"a1B2".repeat(9)}"`);
const refusals: readonly [
  string,
  DeviceConnection | undefined,
  Uint8Array,
  object,
][] = [
  [
    "device connections that are off",
    undefined,
    bytes,
    {
      code: "UNAVAILABLE",
      message:
        "Device connections are off on this device, so nothing was fetched",
    },
  ],
  [
    "a connection that never opened",
    () => Promise.reject(new Error("refused")),
    bytes,
    {
      code: "UNAVAILABLE",
      message:
        "This device could not connect to the other device. It may be offline or missing from this device's settings. Nothing was stored.",
    },
  ],
  [
    "another device in its place",
    () => Promise.reject(mismatch),
    bytes,
    {
      code: "PEER_IDENTITY_MISMATCH",
      message:
        "The device that answered is not the one you named. Nothing was stored.",
    },
  ],
  ["a secret", holding(secret), secret, { code: "SECRET_FOUND" }],
  [
    "more bytes than the block allows",
    holding(Buffer.alloc(101)),
    Buffer.alloc(101),
    { code: "LIMIT_EXCEEDED" },
  ],
];
for (const [name, connect, body, error] of refusals)
  test(`${name} stores nothing and is named`, async () => {
    const work = service(connect).fetch(digest(body), "hub", limits);
    expect(await failure(work)).toMatchObject(error);
    expect(stored()).toEqual([]);
  }, 20_000);

test("a connection lost partway stores nothing even when closing it fails too", async () => {
  const body = Buffer.alloc(1_048_576);
  const connect: DeviceConnection = async (...args) => {
    await holding(body, true)(...args).catch(() => undefined);
    throw new Error("close failed");
  };
  const work = service(connect).fetch(digest(body), "hub", {
    maxBytes: body.length,
  });
  expect(await failure(work)).toMatchObject({
    code: "UNAVAILABLE",
    message:
      "The connection to the other device was lost during the download. Nothing was stored.",
  });
  expect(stored()).toEqual([]);
}, 20_000);

const desk = { nodeId: "desk", role: "hub" } as const;
for (const [name, change, device, message, repair] of [
  [
    "nobody is trusted",
    { peers: [] },
    "desk",
    "trusts no other device",
    "forge mesh trust",
  ],
  [
    "connections are off",
    { enabled: false },
    "desk",
    "connections are off",
    "mesh-node.json",
  ],
  [
    "the device is unknown",
    {},
    "dsk",
    'No trusted device is named "dsk". Trusted: desk.',
    "forge mesh trust",
  ],
  [
    "the device has no route",
    {},
    "desk",
    "desk has no route this device can use",
    "--replace, --port",
  ],
] as const)
  test(`when ${name}, a fetch says what to do next and stores nothing`, async () => {
    await meshIdentity(deviceRoot).acquire();
    const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
    writeMeshNodeConfig(deviceRoot, {
      v: 1,
      enabled: true,
      role: "worker",
      nodeId: "laptop",
      peers: [{ ...desk, publicKeyPem }],
      ...change,
    });
    const block = service(connectTrusted(deviceRoot));
    const error = await failure(block.fetch(of, device, limits));
    expect(error?.message).toContain(message);
    expect(error?.repair).toContain(repair);
    expect(JSON.stringify(error)).not.toContain(deviceRoot);
    expect(stored()).toEqual([]);
  }, 20_000);

test("a limit that is not a number allows nothing, and no limit goes past 16 MiB", async () => {
  const large: DeviceConnection = (_device, _signal, use) =>
    use({
      exchange: () =>
        Promise.resolve(
          Buffer.from(`forge-artifact/1 ${of} ${ARTIFACT_BYTES + 1}\n`),
        ),
    });
  for (const [connect, maxBytes] of [
    [holding(bytes), NaN],
    [large, Infinity],
  ] as const) {
    const work = service(connect).fetch(of, "hub", { maxBytes });
    expect(await failure(work)).toMatchObject({ code: "LIMIT_EXCEEDED" });
  }
}, 20_000);

test("a cancel while connecting is not reported as an offline device", async () => {
  const cancel = new AbortController();
  const connect: DeviceConnection = () => {
    cancel.abort();
    return Promise.reject(new Error("aborted"));
  };
  const block = service(connect, { signal: cancel.signal });
  expect(await failure(block.fetch(of, "hub", limits))).toMatchObject({
    code: "SERVICE_EXPIRED",
  });
}, 20_000);

test("a deadline that passes while the bytes are being saved stores nothing", async () => {
  let now = 0;
  const real = fs.fsyncSync;
  const flush = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    real(fd);
    now = 2;
  });
  try {
    const block = service(holding(bytes), {
      deadline: 1,
      deadlineNow: () => now,
    });
    expect(await failure(block.fetch(of, "hub", limits))).toMatchObject({
      code: "INVOCATION_TIMEOUT",
    });
    expect(flush).toHaveBeenCalled();
  } finally {
    flush.mockRestore();
  }
  expect(stored()).toEqual([]);
}, 20_000);

test("a cancelled fetch removes a file it had already saved", async () => {
  const cancel = new AbortController();
  const link = fs.linkSync;
  let saved = false;
  const publish = spyOn(fs, "linkSync").mockImplementation((from, to) => {
    link(from, to);
    saved = stored().length > 0;
    cancel.abort();
    throw Object.assign(new Error("disk"), { code: "EIO" });
  });
  try {
    const block = service(holding(bytes), { signal: cancel.signal });
    expect(await failure(block.fetch(of, "hub", limits))).toMatchObject({
      code: "SERVICE_EXPIRED",
    });
  } finally {
    publish.mockRestore();
  }
  expect(saved).toBe(true);
  expect(stored()).toEqual([]);
}, 20_000);

for (const stop of ["cancel", "deadline", "put timeout"] as const)
  for (const stuck of [true, false])
    test(`${stop} after publication ${stuck ? "reports the surviving key" : "removes the copy without a warning"}`, async () => {
      const cancel = new AbortController();
      let now = 0;
      const store = blockArtifactStore(deviceRoot, mine);
      let published: string | undefined;
      let attempted: string | undefined;
      const open = spyOn(folder, "privateArtifactStore").mockReturnValue({
        ...store,
        async put(key, body, options) {
          await store.put(key, body, options);
          published = key;
          if (stop === "cancel") cancel.abort();
          if (stop === "deadline") now = 2;
          if (stop === "put timeout")
            throw new ForgeFailure({
              code: "INVOCATION_TIMEOUT",
              message: `Private store failure at ${deviceRoot}`,
              retry: "never",
            });
          throw new BlobError("BLOB_UNAVAILABLE");
        },
        async delete(key) {
          attempted = key;
          if (stuck) throw new Error(`Cannot remove ${deviceRoot}`);
          return await store.delete(key);
        },
      });
      try {
        const block = service(holding(bytes), {
          signal: cancel.signal,
          deadline: 1,
          deadlineNow: () => now,
        });
        const error = await failure(block.fetch(of, "hub", limits));
        if (!published) throw new Error("The store did not publish the copy");
        expect(attempted).toBe(published);
        expect(stored()).toEqual(stuck ? [published] : []);
        if (stuck)
          expect((await store.get(published, limits)).body).toEqual(bytes);
        const cancelled = stop === "cancel";
        const message = cancelled
          ? "Invocation was cancelled"
          : "Invocation deadline exceeded";
        expect(error).toEqual({
          code: cancelled ? "SERVICE_EXPIRED" : "INVOCATION_TIMEOUT",
          message: stuck
            ? `${message}. An unused copy may remain on this device under the key ${published}.`
            : message,
          retry: "never",
        });
      } finally {
        open.mockRestore();
      }
    }, 20_000);

test("a process has one answerer, which refuses everything but artifact requests", async () => {
  const requests = openArtifactRequests(deviceRoot, state);
  try {
    expect(() => openArtifactRequests(deviceRoot, state)).toThrow(
      "This process already answers artifact requests",
    );
    const key = randomUUID();
    const store = blockArtifactStore(deviceRoot, mine);
    await store.put(key, bytes, { ...limits, expectedDigest: of });
    const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
    const peers = [{ nodeId: "laptop", role: "worker", publicKeyPem }];
    writeMeshNodeConfig(deviceRoot, { v: 1, peers });
    const shared = sharingProject(join(base, "project"), mine);
    await setGrant(deviceRoot, shared.digest(), sharingGrant);
    await deviceArtifactOffers(deviceRoot, state)
      .forBlock(mine, signal, offerSource(shared.running))
      .offer(of, key, ["laptop"]);
    const good = writeRequest({ ...mine, digest: of }, 0);
    const reply = await requests.handle(good, laptop, signal);
    expect(Buffer.from(reply).toString()).toEndWith(`\n${bytes.toString()}`);
    for (const other of ["", "telemetry", "forge-artifact/10 x"])
      await expect(
        Promise.resolve(requests.handle(Buffer.from(other), laptop, signal)),
      ).rejects.toThrow("Unknown request from another device");
    requests.close();
    await expect(
      Promise.resolve(requests.handle(good, laptop, signal)),
    ).rejects.toThrow("Unknown request from another device");
    const next = openArtifactRequests(deviceRoot, state);
    requests.close();
    expect(() => openArtifactRequests(deviceRoot, state)).toThrow();
    next.close();
  } finally {
    requests.close();
  }
}, 20_000);
