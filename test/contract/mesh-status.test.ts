import { expect, setDefaultTimeout, test } from "bun:test";
import {
  decodeStatus,
  encodeRefusal,
  encodeStatus,
  encodeStatusRequest,
  meshStatusBytes,
  isStatusRequest,
  refusals,
} from "../../src/contract/mesh-status.ts";
setDefaultTimeout(5000);
const status = {
  forge: { version: "0.0.18", commit: "a".repeat(40), modified: false },
  load: { cpuPressurePct: 12, freeMemoryMb: 2048, freeDiskMb: 4096 },
};
const bytes = (value: unknown) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
const wire = { schema: "forge.mesh-status/1", ...status };

test("a status request is accepted and a known answer survives the trip", () => {
  expect(isStatusRequest(encodeStatusRequest())).toBe(true);
  expect(decodeStatus(encodeStatus(status))).toEqual(status);
  const source = { ...status, forge: { ...status.forge, commit: null } };
  expect(decodeStatus(encodeStatus(source))).toEqual(source);
});
test("only the agreed fields leave this device", () => {
  const extra = {
    forge: { ...status.forge, hostname: "secret" },
    load: { ...status.load, path: "/home/secret" },
    user: "secret",
  };
  expect(JSON.parse(Buffer.from(encodeStatus(extra)).toString())).toEqual(wire);
});
for (const refusal of refusals)
  test(`the refusal ${refusal} survives the trip`, () => {
    expect(decodeStatus(encodeRefusal(refusal))).toBe(refusal);
  });
for (const request of ["", "forge.mesh-status/1", "forge.mesh-status/1 more"])
  test(`"${request}" is not a status request`, () => {
    expect(isStatusRequest(Buffer.from(request))).toBe(false);
  });
test("an answer that is not valid UTF-8 is not accepted", () => {
  expect(decodeStatus(new Uint8Array([0xff, 0xfe]))).toBeUndefined();
});
const { forge, load } = status;
for (const [name, answer] of Object.entries({
  "an extra field": { ...wire, host: "x" },
  "an extra build field": { ...wire, forge: { ...forge, host: "x" } },
  "an extra load field": { ...wire, load: { ...load, host: "x" } },
  "another schema": { ...wire, schema: "forge.mesh-status/2" },
  "no load": { schema: wire.schema, forge },
  "a version with terminal codes": {
    ...wire,
    forge: { ...forge, version: "0.0.1\u001b[31m" },
  },
  "a short commit": { ...wire, forge: { ...forge, commit: "abc" } },
  "a text flag": { ...wire, forge: { ...forge, modified: "no" } },
  "pressure over 100": { ...wire, load: { ...load, cpuPressurePct: 101 } },
  "negative memory": { ...wire, load: { ...load, freeMemoryMb: -1 } },
  "a fraction of disk": { ...wire, load: { ...load, freeDiskMb: 1.5 } },
  "an unknown refusal": { refused: "because" },
  "a refusal with more": { refused: "unknown_kind", detail: "x" },
  "a repeated field": JSON.stringify(wire).replace("{", '{"schema":"x",'),
  nothing: "",
  "too many bytes": JSON.stringify(wire) + " ".repeat(meshStatusBytes),
}))
  test(`an answer with ${name} is not accepted`, () => {
    expect(decodeStatus(bytes(answer))).toBeUndefined();
  });
