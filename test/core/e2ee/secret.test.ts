import { test, expect } from "bun:test";
import { inspect } from "node:util";
import {
  sealSecret,
  openSecret,
  addDevice,
  removeDevice,
} from "../../../src/core/e2ee/secret.ts";
const a = { id: "a", key: crypto.getRandomValues(new Uint8Array(32)) };
test("membership has only visible nonblank ids and envelope fields are own", async () => {
  const e = await first();
  const hidden = Object.defineProperty({ ...e.wrappedDeks }, "hidden", {
    value: e.wrappedDeks.a,
  });
  for (const wrappedDeks of [
    hidden,
    { ...e.wrappedDeks, " ": e.wrappedDeks.a! },
  ])
    await invalid(openSecret({ ...e, wrappedDeks }, a, "token", 1));
  const { v, ...rest } = e;
  await invalid(
    openSecret(
      Object.assign(Object.create({ v }) as typeof e, rest, { extra: true }),
      a,
      "token",
      1,
    ),
  );
}, 5000);
test("thenable rejection is observed while use fails synchronously", async () => {
  const secret = await openSecret(await first(), a, "token", 1);
  let observed = false;
  expect(() =>
    secret.use(() => ({
      then(_: unknown, reject: (reason: Error) => void) {
        observed = true;
        reject(Error("fixture"));
      },
    })),
  ).toThrow(ForgeFailure);
  await Promise.resolve();
  expect(observed).toBeTrue();
}, 5000);
async function invalid(result: Promise<unknown>) {
  await expect(result).rejects.toThrow(ForgeFailure);
  await expect(result).rejects.toMatchObject({
    error: { code: "SECRET_ENVELOPE_INVALID" },
  });
}
test("opening requires an own wrap before unwrapping", async () => {
  await invalid(openSecret(await first(), b, "token", 1));
}, 5000);
test("survivors must already belong to the envelope", async () => {
  await invalid(removeDevice(await pair(), a, "b", [c], "token", 1));
}, 5000);
test("device keys require exactly 32 bytes before wrapping", async () => {
  for (const size of [31, 33])
    await invalid(
      sealSecret("token", new Uint8Array(), [
        { ...a, key: new Uint8Array(size) },
      ]),
    );
}, 5000);
test("minimum epoch is a positive safe integer", async () => {
  const e = await first();
  for (const n of [0, -1, 0.5]) await invalid(openSecret(e, a, "token", n));
  await invalid(openSecret({ ...e, keyEpoch: 2 ** 53 }, a, "token", 1));
}, 5000);
test("every unopened wrap must have the exact wrapped key shape", async () => {
  const e = await pair();
  const w = e.wrappedDeks.b!;
  for (const bWrap of [
    null,
    { ...w, v: 2 },
    { ...w, alg: "other" },
    { ...w, extra: true },
    { ...w, iv: " " },
    { ...w, ct: "" },
    { ...w, salt: 1 },
  ]) {
    await invalid(
      openSecret(
        { ...e, wrappedDeks: { ...e.wrappedDeks, b: bWrap } } as typeof e,
        a,
        "token",
        1,
      ),
    );
  }
}, 5000);
test("each use receives a fresh copy of the original bytes", async () => {
  const secret = await openSecret(await first(), a, "token", 1);
  const read = () => secret.use((bytes) => new TextDecoder().decode(bytes));
  expect(read()).toBe(value);
  expect(read()).toBe(value);
}, 5000);
test("blank secret ids and empty membership are refused", async () => {
  await invalid(sealSecret(" ", new Uint8Array(), [a]));
  await invalid(sealSecret("token", new Uint8Array(), []));
}, 5000);
const b = { id: "b", key: a.key };
const value = crypto.randomUUID();
const first = () => sealSecret("token", new TextEncoder().encode(value), [a]);
test("unauthorised device", async () => {
  await expect(openSecret(await first(), b, "token", 1)).rejects.toThrow();
}, 5000);
for (const field of ["secretId", "keyEpoch", "device"]) {
  test(
    "swapped " + field,
    async () => {
      const e = await first();
      const changed =
        field === "device"
          ? { ...e, wrappedDeks: { b: e.wrappedDeks.a! } }
          : { ...e, [field]: field === "secretId" ? "other" : 2 };
      await expect(
        openSecret(changed, field === "device" ? b : a, "token", 1),
      ).rejects.toThrow();
    },
    5000,
  );
}
test("removed device cannot read new epoch even with transplanted wrap", async () => {
  const old = await addDevice(await first(), a, b, "token", 1);
  const next = await removeDevice(old, b, "a", [b], "token", 1);
  expect(next.keyEpoch).toBe(2);
  expect(next.wrappedDeks.a).toBeUndefined();
  await expect(openSecret(next, a, "token", 1)).rejects.toThrow();
  await expect(
    openSecret({ ...next, wrappedDeks: old.wrappedDeks }, a, "token", 1),
  ).rejects.toThrow();
  const secret = await openSecret(next, b, "token", 1);
  expect(
    secret.use((bytes) => new TextDecoder().decode(bytes) === value),
  ).toBeTrue();
  expect(JSON.stringify([old, next, secret]) + inspect(secret)).not.toContain(
    value,
  );
}, 5000);
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { wrapKey, unwrapKey } from "../../../src/core/e2ee/envelope.ts";
const c = { id: "c", key: new Uint8Array(32) };
const pair = async () => addDevice(await first(), a, b, "token", 1);
for (const [id, n] of [
  ["other", 1],
  ["token", 2],
] as const)
  test(
    "reject intact substitution or replay " + id,
    async () => {
      const e = await pair();
      for (const op of [
        openSecret(e, a, id, n),
        addDevice(e, a, c, id, n),
        removeDevice(e, a, "b", [a], id, n),
      ])
        await expect(op).rejects.toThrow(ForgeFailure);
    },
    5000,
  );
for (const mode of ["strip", "insert", "rename"])
  test(
    "authenticated membership " + mode,
    async () => {
      const e = await pair();
      const w = { ...e.wrappedDeks };
      if (mode !== "strip") w.c = w.b!;
      if (mode !== "insert") delete w.b;
      await expect(
        openSecret({ ...e, wrappedDeks: w }, a, "token", 1),
      ).rejects.toThrow(ForgeFailure);
    },
    5000,
  );
for (const [name, list] of Object.entries({
  wrong: [{ ...a, key: c.key }],
  missing: [],
  extra: [a, c],
  removed: [b],
  unknown: [c],
  duplicate: [a, a],
}))
  test(
    "remaining " + name,
    async () => {
      await expect(
        removeDevice(await pair(), a, "b", list, "token", 1),
      ).rejects.toThrow(ForgeFailure);
    },
    5000,
  );
test("malformed fields and version", async () => {
  const e = await first();
  for (const patch of [
    { v: 2 },
    { extra: true },
    { wrappedDeks: null },
    { keyEpoch: 1.5 },
    { secretId: 4 },
    { wrappedDeks: { ...e.wrappedDeks, " ": null } },
  ])
    await expect(
      openSecret({ ...e, ...patch } as typeof e, a, "token", 1),
    ).rejects.toThrow(ForgeFailure);
  await expect(openSecret(null!, a, "token", 1)).rejects.toThrow(ForgeFailure);
  for (const devices of [
    [a, a],
    [null!],
    [{ ...a, id: " " }],
    [{ ...a, key: new Uint8Array(31) }],
  ])
    await expect(
      sealSecret("token", new Uint8Array(), devices),
    ).rejects.toThrow(ForgeFailure);
}, 5000);
const dek = (e: Awaited<ReturnType<typeof first>>) =>
  unwrapKey(
    a.key,
    ["forge.secret.v1", "token", e.keyEpoch, "a"],
    e.wrappedDeks.a,
  );
for (const [id, n] of [
  ["other", 1],
  ["token", 2],
] as const)
  test(
    "ciphertext binds context despite valid wrap " + id,
    async () => {
      const e = await first();
      const wrap = await wrapKey(
        a.key,
        ["forge.secret.v1", id, n, "a"],
        await dek(e),
      );
      await expect(
        openSecret(
          { ...e, secretId: id, keyEpoch: n, wrappedDeks: { a: wrap } },
          a,
          id,
          n,
        ),
      ).rejects.toThrow(ForgeFailure);
    },
    5000,
  );
test("current members can write and removed members retain old reads but rotation changes the key", async () => {
  const old = await pair();
  const next = await removeDevice(old, a, "b", [a], "token", 1);
  expect(await dek(next)).not.toEqual(await dek(old));
  expect(await openSecret(old, b, "token", 1)).toBeDefined();
  await expect(addDevice(next, a, c, "token", 1)).rejects.toThrow(ForgeFailure);
  await expect(removeDevice(next, a, "a", [], "token", 1)).rejects.toThrow(
    ForgeFailure,
  );
}, 5000);
test("consumer copies wiped and errors redacted", async () => {
  const secret = await openSecret(await first(), a, "token", 1);
  expect(secret.use((x) => x).every((x) => x === 0)).toBeTrue();
  let seen: Uint8Array | undefined;
  try {
    secret.use((x) => {
      seen = x;
      throw Error(value);
    });
  } catch (e) {
    expect(e).toBeInstanceOf(ForgeFailure);
    expect(e).toMatchObject({
      error: { code: "SECRET_CONSUMER_FAILED", retry: "never" },
    });
    expect((e as Error).cause).toBeUndefined();
    expect(String(e) + inspect(e) + JSON.stringify(e)).not.toContain(value);
    expect(seen?.every((x) => x === 0)).toBeTrue();
    return;
  }
  throw Error("missing failure");
}, 5000);
test("remaining wrap authenticates a different key", async () => {
  const e = await addDevice(await pair(), a, c, "token", 1);
  const wrap = await wrapKey(
    b.key,
    ["forge.secret.v1", "token", 1, "b"],
    new Uint8Array(32),
  );
  await expect(
    removeDevice(
      { ...e, wrappedDeks: { ...e.wrappedDeks, b: wrap } },
      a,
      "c",
      [a, b],
      "token",
      1,
    ),
  ).rejects.toThrow(ForgeFailure);
}, 5000);
test("exact survivors and mutation epoch", async () => {
  const e = await addDevice(await pair(), a, c, "token", 1);
  for (const list of [[a], [a, a], [a, c], [a, b, c]])
    await expect(removeDevice(e, a, "c", list, "token", 1)).rejects.toThrow(
      ForgeFailure,
    );
  await expect(removeDevice(e, a, "x", [a, b], "token", 1)).rejects.toThrow(
    ForgeFailure,
  );
  await expect(addDevice(e, a, b, "token", 1)).rejects.toThrow(ForgeFailure);
  const next = await removeDevice(e, a, "c", [a, b], "token", 1);
  await expect(removeDevice(next, a, "b", [a], "token", 1)).rejects.toThrow(
    ForgeFailure,
  );
}, 5000);
test("inherited wrap does not authorise a device", async () => {
  const e = await first();
  const wrappedDeks = {};
  Object.setPrototypeOf(wrappedDeks, e.wrappedDeks);
  await expect(
    openSecret({ ...e, wrappedDeks }, a, "token", 1),
  ).rejects.toThrow();
}, 5000);
