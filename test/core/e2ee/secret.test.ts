import { test, expect } from "bun:test";
import { inspect } from "node:util";
import {
  sealSecret,
  openSecret,
  addDevice,
  removeDevice,
} from "../../../src/core/e2ee/secret.ts";
const a = { id: "a", key: crypto.getRandomValues(new Uint8Array(32)) };
const b = { id: "b", key: a.key };
const value = crypto.randomUUID();
const first = () => sealSecret("token", new TextEncoder().encode(value), [a]);
test("unauthorised device", async () => {
  await expect(openSecret(await first(), b)).rejects.toThrow();
});
for (const field of ["secretId", "keyEpoch", "device"]) {
  test("swapped " + field, async () => {
    const e = await first();
    const changed =
      field === "device"
        ? { ...e, wrappedDeks: { b: e.wrappedDeks.a! } }
        : { ...e, [field]: field === "secretId" ? "other" : 2 };
    await expect(
      openSecret(changed, field === "device" ? b : a),
    ).rejects.toThrow();
  });
}
test("removed device cannot read new epoch even with transplanted wrap", async () => {
  const old = await addDevice(await first(), a, b);
  const next = await removeDevice(old, b, "a", [b]);
  expect(next.keyEpoch).toBe(2);
  expect(next.wrappedDeks.a).toBeUndefined();
  await expect(openSecret(next, a)).rejects.toThrow();
  await expect(
    openSecret({ ...next, wrappedDeks: old.wrappedDeks }, a),
  ).rejects.toThrow();
  const secret = await openSecret(next, b);
  expect(
    secret.use((bytes) => new TextDecoder().decode(bytes) === value),
  ).toBeTrue();
  expect(JSON.stringify([old, next, secret]) + inspect(secret)).not.toContain(
    value,
  );
});
test("inherited wrap does not authorise a device", async () => {
  const e = await first();
  const wrappedDeks = {};
  Object.setPrototypeOf(wrappedDeks, e.wrappedDeks);
  await expect(openSecret({ ...e, wrappedDeks }, a)).rejects.toThrow();
});
