import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerArtifactRequests } from "../../../src/assembly/artifact-transfer/answer.ts";
import {
  ARTIFACT_BYTES,
  writeRequest,
} from "../../../src/assembly/artifact-transfer/format.ts";
import {
  createArtifactOffers,
  deviceKey,
  type ArtifactOffers,
  type OfferRules,
} from "../../../src/assembly/artifact-transfer/offers.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { digest } from "../../../src/core/trust/index.ts";
import { memory } from "../../adapters/artifact-store/memory.ts";

const { signal } = new AbortController();
let owner: { namespace: string; project: string };
const bytes = randomBytes(100);
let asked: typeof owner & { digest: string };
let root: string;
let state: LocalState;
let held: ReturnType<typeof memory>;
let key: string;
let offers: ArtifactOffers;
let known: Map<string, KeyObject>;
let since: Map<string, number>;
const { publicKey } = generateKeyPairSync("ed25519");
const from = { root: "/project", block: "v1" };
const rules: OfferRules = {
  deviceKeys: () =>
    new Map([...known].map(([id, key]) => [id, deviceKey(key)])),
  approvedSince: (_owner, { root, block }) =>
    Promise.resolve(since.get(`${root} ${block}`)),
};

async function put(content: Uint8Array) {
  const at = randomUUID();
  const expectedDigest = digest(content);
  await held.store.put(at, content, {
    expectedDigest,
    maxBytes: content.length,
  });
  return at;
}
beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "offers-")));
  state = LocalState.deviceRecords(root);
  await state.open(true, signal);
});
beforeEach(async () => {
  owner = { namespace: "example.org/one", project: randomUUID() };
  asked = { ...owner, digest: digest(bytes) };
  held = memory();
  key = await put(bytes);
  known = new Map(["laptop", "phone", "tablet"].map((id) => [id, publicKey]));
  since = new Map([["/project v1", 1]]);
  offers = createArtifactOffers(state, () => held.store, rules);
});
afterAll(async () => {
  await state.close();
  rmSync(root, { recursive: true, force: true });
});
const mine = () => offers.forBlock(owner, signal, from);
const allowed = async (...nodes: string[]) => {
  const found = await Promise.all(
    nodes.map((node) =>
      offers.lookup(asked, { nodeId: node, publicKey }, signal),
    ),
  );
  return nodes.filter((_, index) => found[index]);
};
const code = (work: Promise<unknown>) =>
  work.then(
    () => "RESOLVED",
    (error: unknown) =>
      error instanceof ForgeFailure ? error.error.code : String(error),
  );

test("nobody may read before an offer, and asking creates no record", async () => {
  const emptyRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "offers-")));
  const empty = LocalState.deviceRecords(emptyRoot);
  try {
    offers = createArtifactOffers(empty, () => held.store, rules);
    expect(await allowed("laptop")).toEqual([]);
    expect(await mine().list()).toEqual([]);
    expect(readdirSync(emptyRoot)).toEqual([]);
    for (const devices of [[], [" "]])
      expect(await code(mine().offer(asked.digest, key, devices))).toBe(
        "INPUT_INVALID",
      );
    expect(await mine().list()).toEqual([]);
  } finally {
    await empty.close();
    rmSync(emptyRoot, { recursive: true, force: true });
  }
}, 5000);

test("an offer names its devices, grows, and is withdrawn from one device or all", async () => {
  await mine().offer(asked.digest, key, ["phone"]);
  const moved = await put(bytes);
  const offer = {
    ...asked,
    key: moved,
    size: 100,
    devices: ["laptop", "phone"],
  };
  expect(await mine().offer(asked.digest, moved, ["laptop", "phone"])).toEqual(
    offer,
  );
  expect(await mine().list()).toEqual([offer]);
  expect(
    (await offers.lookup(asked, { nodeId: "phone", publicKey }, signal))?.key,
  ).toBe(moved);
  expect(await allowed("laptop", "phone", "tablet")).toEqual([
    "laptop",
    "phone",
  ]);
  expect(await mine().withdraw(asked.digest, "tablet")).toBe(false);
  expect(await mine().withdraw(asked.digest, "phone")).toBe(true);
  expect(await allowed("laptop", "phone")).toEqual(["laptop"]);
  expect(await mine().withdraw(asked.digest, "laptop")).toBe(true);
  expect(await mine().list()).toEqual([]);
  await mine().offer(asked.digest, key, ["laptop", "phone"]);
  expect(await mine().withdraw(asked.digest)).toBe(true);
  expect(await allowed("laptop", "phone")).toEqual([]);
  expect(await mine().withdraw(asked.digest)).toBe(false);
}, 5000);

test("another block or project cannot see, use or withdraw an offer", async () => {
  await mine().offer(asked.digest, key, ["laptop"]);
  const others = [
    { ...owner, namespace: "example.org/two" },
    { ...owner, project: randomUUID() },
  ];
  for (const other of others) {
    const block = offers.forBlock(other, signal, from);
    expect(await block.list()).toEqual([]);
    expect(await block.withdraw(asked.digest)).toBe(false);
    const wrong = { ...other, digest: asked.digest };
    expect(
      await offers.lookup(wrong, { nodeId: "laptop", publicKey }, signal),
    ).toBeUndefined();
  }
  expect(await allowed("laptop")).toEqual(["laptop"]);
}, 5000);

test("missing, damaged and oversized bytes cannot be offered", async () => {
  const offer = (at: string, of = asked.digest) =>
    code(mine().offer(of, at, ["laptop"]));
  expect(await offer(randomUUID())).toBe("UNAVAILABLE");
  held.change(key);
  expect(await offer(key)).toBe("UNAVAILABLE");
  const large = Buffer.alloc(ARTIFACT_BYTES + 1);
  expect(await offer(await put(large), digest(large))).toBe("LIMIT_EXCEEDED");
  expect(await mine().list()).toEqual([]);
}, 5000);

test("an offer whose artifact was deleted serves nothing", async () => {
  await mine().offer(asked.digest, key, ["laptop"]);
  await held.store.delete(key);
  const reply = await answerArtifactRequests(offers.lookup)(
    writeRequest(asked, 0),
    { nodeId: "laptop", publicKey },
    signal,
  );
  expect(Buffer.from(reply).toString()).toBe(
    "forge-artifact/1 refused unusable\n",
  );
}, 5000);

test("withdrawing by key keeps an offer that has moved to another key", async () => {
  await mine().offer(asked.digest, key, ["laptop"]);
  const moved = await put(bytes);
  const listed = spyOn(StateOwner.prototype, "get");
  listed.mockImplementationOnce(function (this: StateOwner, ...args) {
    const row = this.list(...args)[0]!;
    const value = { ...(row.value as object), key: moved };
    const actor = { kind: "agent", id: "other" } as const;
    return this.put(...args, value, actor, { expectRevision: row.revision });
  });
  try {
    await mine().whileHeld((withdrawKey) => Promise.resolve(withdrawKey(key)));
  } finally {
    listed.mockRestore();
  }
  expect(await mine().list()).toMatchObject([{ key: moved }]);
}, 5000);

for (const [name, stat] of [
  [
    "deleted",
    (at: string) => held.store.delete(at).then(() => held.store.stat(at)),
  ],
  ["unreadable", () => Promise.reject(new Error("disk"))],
] as const)
  test(`bytes that are ${name} right after the offer was saved leave no offer`, async () => {
    const racing = createArtifactOffers(
      state,
      () => ({ get: (at, options) => held.store.get(at, options), stat }),
      rules,
    );
    const offer = racing
      .forBlock(owner, signal, from)
      .offer(asked.digest, key, ["laptop"]);
    expect(await code(offer)).toBe("UNAVAILABLE");
    expect(await mine().list()).toEqual([]);
  }, 5000);

test("an offer cancelled after its bytes were deleted leaves no offer", async () => {
  const cancel = new AbortController();
  const racing = createArtifactOffers(
    state,
    () => ({
      get: (at, options) => held.store.get(at, options),
      async stat(at) {
        cancel.abort();
        await held.store.delete(at);
        return held.store.stat(at);
      },
    }),
    rules,
  );
  const offer = racing
    .forBlock(owner, cancel.signal, from)
    .offer(asked.digest, key, ["laptop"]);
  expect(await code(offer)).toBe("UNAVAILABLE");
  expect(await mine().list()).toEqual([]);
}, 5000);

test("at most 64 devices share one offer", async () => {
  const many = Array.from({ length: 64 }, (_, n) => `device-${n}`);
  for (const id of [...many, "one-more"]) known.set(id, publicKey);
  await mine().offer(asked.digest, key, many);
  expect(await code(mine().offer(asked.digest, key, ["one-more"]))).toBe(
    "LIMIT_EXCEEDED",
  );
  expect(await allowed("device-63", "one-more")).toEqual(["device-63"]);
}, 5000);

test("a withdrawal that races with another change still takes effect and keeps that change", async () => {
  await mine().offer(asked.digest, key, ["laptop", "phone", "tablet"]);
  const raced = spyOn(StateOwner.prototype, "get");
  raced.mockImplementationOnce(function (this: StateOwner, ...args) {
    const row = this.list(...args)[0]!;
    const saved = row.value as { devices: { nodeId: string }[] };
    const devices = saved.devices.filter(({ nodeId }) => nodeId !== "tablet");
    const value = { ...saved, devices };
    const actor = { kind: "agent", id: "other" } as const;
    this.put(...args, value, actor, { expectRevision: row.revision });
    return row;
  });
  try {
    expect(await mine().withdraw(asked.digest, "phone")).toBe(true);
  } finally {
    raced.mockRestore();
  }
  expect(await allowed("laptop", "phone", "tablet")).toEqual(["laptop"]);
}, 5000);

test("a device counts only with the key it was offered to, verified and still in the settings", async () => {
  await mine().offer(asked.digest, key, ["laptop", "phone"]);
  const other = generateKeyPairSync("ed25519").publicKey;
  const ask = (verified: KeyObject) =>
    offers.lookup(asked, { nodeId: "laptop", publicKey: verified }, signal);
  const shown = async () => (await mine().list())[0]?.devices;
  expect(await ask(publicKey)).toBeDefined();
  expect(await ask(other)).toBeUndefined();
  known.set("laptop", other);
  expect(await ask(publicKey)).toBeUndefined();
  expect(await ask(other)).toBeUndefined();
  expect(await shown()).toEqual(["phone"]);
  known.delete("laptop");
  expect(await ask(publicKey)).toBeUndefined();
  expect(await shown()).toEqual(["phone"]);
  await mine().offer(asked.digest, key, ["phone"]);
  known.set("laptop", publicKey);
  expect(await ask(publicKey)).toBeUndefined();
}, 5000);

test("each device keeps the approval it was offered under, and one that ended or cannot be read counts for nobody", async () => {
  const clone = { root: "/clone", block: "v2" };
  since.set("/clone v2", 5);
  await mine().offer(asked.digest, key, ["laptop"]);
  await offers
    .forBlock(owner, signal, clone)
    .offer(asked.digest, key, ["phone"]);
  expect(await allowed("laptop", "phone")).toEqual(["laptop", "phone"]);
  since.delete("/project v1");
  expect(await allowed("laptop", "phone")).toEqual(["phone"]);
  since.set("/project v1", 3);
  expect(await allowed("laptop", "phone")).toEqual(["phone"]);
  expect(await mine().list()).toMatchObject([{ devices: ["phone"] }]);
  const unreadableRules = {
    ...rules,
    approvedSince: () => Promise.reject(new Error("disk")),
  };
  const blind = createArtifactOffers(state, () => held.store, unreadableRules);
  const phone = { nodeId: "phone", publicKey };
  expect(await blind.lookup(asked, phone, signal)).toBeUndefined();
  expect(await blind.forBlock(owner, signal, clone).list()).toEqual([]);
}, 5000);

test("a block whose approval cannot be confirmed offers nothing", async () => {
  since.clear();
  const unknown = offers.forBlock(owner, signal);
  for (const block of [mine(), unknown])
    expect(await code(block.offer(asked.digest, key, ["laptop"]))).toBe(
      "GRANT_REQUIRED",
    );
  since.set("/project v1", 1);
  expect(await mine().list()).toEqual([]);
}, 5000);

test("an offer saved without device keys serves nobody and is replaced by the next offer", async () => {
  await mine().offer(asked.digest, key, ["laptop"]);
  const saved = spyOn(StateOwner.prototype, "get");
  const old = function (this: StateOwner, ...args: [string, string]) {
    const row = this.list(...args)[0]!;
    return { ...row, value: { ...(row.value as object), devices: ["laptop"] } };
  };
  try {
    saved.mockImplementationOnce(old);
    expect(await allowed("laptop")).toEqual([]);
    saved.mockImplementationOnce(old);
    await mine().offer(asked.digest, key, ["phone"]);
  } finally {
    saved.mockRestore();
  }
  expect(await allowed("laptop", "phone")).toEqual(["phone"]);
  const lease = await state.acquire(false, signal);
  try {
    const rows = lease.value!.list(
      `~copy/artifact-offers/${createHash("sha256")
        .update(JSON.stringify([owner.namespace, owner.project]))
        .digest("hex")}`,
    );
    expect(rows[0]?.value).toMatchObject({ devices: [{ nodeId: "phone" }] });
  } finally {
    await lease.close();
  }
}, 5000);

test("an offer cancelled after it was saved still says which devices it reached", async () => {
  await mine().offer(asked.digest, key, ["tablet"]);
  const cancel = new AbortController();
  const late = createArtifactOffers(
    state,
    () => ({
      get: (at, options) => held.store.get(at, options),
      stat(at) {
        cancel.abort();
        return held.store.stat(at);
      },
    }),
    {
      ...rules,
      approvedSince: (...args) =>
        cancel.signal.aborted
          ? Promise.reject(new Error("cancelled"))
          : rules.approvedSince(...args),
    },
  );
  const block = late.forBlock(owner, cancel.signal, from);
  const offer = await block.offer(asked.digest, key, ["phone", "laptop"]);
  const all = ["laptop", "phone", "tablet"];
  expect(offer.devices).toEqual(all);
  expect(await allowed(...all)).toEqual(all);
}, 5000);
