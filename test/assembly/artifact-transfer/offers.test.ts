import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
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
  type ArtifactOffers,
} from "../../../src/assembly/artifact-transfer/offers.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { digest } from "../../../src/core/trust/index.ts";
import { memory } from "../../adapters/artifact-store/memory.ts";

const { signal } = new AbortController();
const owner = { namespace: "example.org/one", project: randomUUID() };
const others = [
  { ...owner, namespace: "example.org/two" },
  { ...owner, project: randomUUID() },
];
const bytes = randomBytes(100);
const asked = { ...owner, digest: digest(bytes) };
let root: string;
let state: LocalState;
let held: ReturnType<typeof memory>;
let key: string;
let offers: ArtifactOffers;

async function put(content: Uint8Array) {
  const at = randomUUID();
  const expectedDigest = digest(content);
  await held.store.put(at, content, {
    expectedDigest,
    maxBytes: content.length,
  });
  return at;
}
beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "offers-")));
  state = LocalState.deviceRecords(root);
  held = memory();
  key = await put(bytes);
  offers = createArtifactOffers(state, () => held.store);
});
afterEach(async () => {
  await state.close();
  rmSync(root, { recursive: true, force: true });
});
const mine = () => offers.forBlock(owner, signal);
const allowed = async (...nodes: string[]) => {
  const found = await Promise.all(
    nodes.map((node) => offers.lookup(asked, node, signal)),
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
  expect(await allowed("laptop")).toEqual([]);
  expect(await mine().list()).toEqual([]);
  expect(readdirSync(root)).toEqual([]);
  for (const devices of [[], [" "]])
    expect(await code(mine().offer(asked.digest, key, devices))).toBe(
      "INPUT_INVALID",
    );
  expect(await mine().list()).toEqual([]);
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
  expect((await offers.lookup(asked, "phone", signal))?.key).toBe(moved);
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
  for (const other of others) {
    const block = offers.forBlock(other, signal);
    expect(await block.list()).toEqual([]);
    expect(await block.withdraw(asked.digest)).toBe(false);
    const wrong = { ...other, digest: asked.digest };
    expect(await offers.lookup(wrong, "laptop", signal)).toBeUndefined();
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
    { nodeId: "laptop" },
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
    const racing = createArtifactOffers(state, () => ({
      get: (at, options) => held.store.get(at, options),
      stat,
    }));
    const offer = racing
      .forBlock(owner, signal)
      .offer(asked.digest, key, ["laptop"]);
    expect(await code(offer)).toBe("UNAVAILABLE");
    expect(await mine().list()).toEqual([]);
  }, 5000);

test("an offer cancelled after its bytes were deleted leaves no offer", async () => {
  const cancel = new AbortController();
  const racing = createArtifactOffers(state, () => ({
    get: (at, options) => held.store.get(at, options),
    async stat(at) {
      cancel.abort();
      await held.store.delete(at);
      return held.store.stat(at);
    },
  }));
  const offer = racing
    .forBlock(owner, cancel.signal)
    .offer(asked.digest, key, ["laptop"]);
  expect(await code(offer)).toBe("UNAVAILABLE");
  expect(await mine().list()).toEqual([]);
}, 5000);

test("at most 64 devices share one offer", async () => {
  const many = Array.from({ length: 64 }, (_, n) => `device-${n}`);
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
    const value = { ...(row.value as object), devices: ["laptop", "phone"] };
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
