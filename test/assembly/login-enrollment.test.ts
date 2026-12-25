import { test, expect } from "bun:test";
import { checkStartPin } from "../../src/assembly/login-enrollment.ts";
const target = { origin: "https://host.example", project: "alpha" };
const scope = {
  projectId: "incarnation",
  zoneId: "org",
  assignmentGeneration: 1,
  signingPublicKey: Buffer.alloc(32, 1).toString("base64url"),
};
test("signed start requires a key id before browser approval", () => {
  expect(() => checkStartPin(undefined, scope, target)).toThrow();
  expect(
    checkStartPin(undefined, { ...scope, kid: "key" }, target).firstTrust,
  ).toBe(true);
});
