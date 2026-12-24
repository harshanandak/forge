import { expect, test } from "bun:test";
import { decideDeviceRead } from "../../../src/blocks/device/policy.ts";
const grant = {
  person: "p",
  requestingDevice: "d",
  targetDevice: "d",
  project: "project",
  zone: "z",
  assignmentGeneration: 1,
  folderId: "f",
  folderGeneration: 2,
  operation: "read",
  blockDigest: "a".repeat(64),
  expiresAt: 101,
  grantRevision: 3,
  deviceRevocation: 0,
  personRevocation: 0,
  grantRevocation: 0,
};
const request = { ...grant, caller: "cli" };
test("every binding is mandatory and exact on both sides", () => {
  const result = decideDeviceRead(request, grant, 100);
  expect(result).toEqual({
    request,
    allowed: true,
    reason: "allowed",
  });
  if (!result.allowed) throw Error("unexpected refusal");
  expect(result.request).not.toBe(request);
  expect(Object.isFrozen(result.request)).toBe(true);
  for (const side of ["request", "grant"]) {
    const input = side === "request" ? request : grant;
    const reason = side === "request" ? "invalid_request" : "invalid_grant";
    const check = (
      value: unknown,
      why: "mismatch" | "invalid_request" | "invalid_grant",
    ) =>
      expect(
        side === "request"
          ? decideDeviceRead(value, grant, 100)
          : decideDeviceRead(request, value, 100),
      ).toEqual({ allowed: false, reason: why });
    check({ ...input, extra: true }, reason);
    for (const [key, value] of Object.entries(input)) {
      const copy: Record<string, unknown> = { ...input };
      delete copy[key];
      check(copy, reason);
      for (const bad of [null, "*", false])
        check({ ...input, [key]: bad }, reason);
      const changed =
        typeof value === "number"
          ? value + 1
          : key === "operation"
            ? "list"
            : key === "blockDigest"
              ? "b".repeat(64)
              : key === "caller"
                ? "mcp"
                : "other";
      check(
        { ...input, [key]: changed },
        key === "caller" ? reason : "mismatch",
      );
    }
  }
}, 1000);
test("shipped code still requires a live local grant", () => {
  expect(decideDeviceRead(request, undefined, 100).reason).toBe(
    "invalid_grant",
  );
  expect(decideDeviceRead(request, grant, 101).reason).toBe("expired");
  for (const now of [NaN, -1, 1.5, Infinity, "100", 2 ** 53])
    expect(
      Reflect.apply(decideDeviceRead, undefined, [request, grant, now]),
    ).toEqual({ allowed: false, reason: "invalid_time" });
  for (const caller of ["serve", "hosted", "mcp"])
    expect(decideDeviceRead({ ...request, caller }, grant, 100).allowed).toBe(
      false,
    );
  for (const operation of ["list", "write"])
    expect(
      decideDeviceRead({ ...request, operation }, { ...grant, operation }, 100)
        .allowed,
    ).toBe(operation === "list");
  const remote = { ...grant, targetDevice: "elsewhere" };
  expect(
    decideDeviceRead({ ...remote, caller: "cli" }, remote, 100).reason,
  ).toBe("remote");
}, 1000);
test("only plain data records with bounded identifiers and valid counters bind", () => {
  const invalid = (value: unknown) =>
    expect(decideDeviceRead(value, grant, 100).reason).toBe("invalid_request");
  invalid(
    Object.defineProperty({ ...request }, "person", { enumerable: false }),
  );
  invalid(Object.setPrototypeOf({ ...request }, {}));
  invalid({ ...request, [Symbol()]: true });
  invalid(Object.defineProperty({ ...request }, "extra", { value: true }));
  invalid(
    Object.defineProperty({ ...request }, "person", {
      get() {
        throw Error("getter invoked");
      },
    }),
  );
  const invalidGrant = (value: unknown) =>
    expect(decideDeviceRead(request, value, 100).reason).toBe("invalid_grant");
  invalidGrant(
    Object.defineProperty({ ...grant }, "person", {
      get() {
        throw Error("getter invoked");
      },
    }),
  );
  invalidGrant({ ...grant, [Symbol()]: true });
  invalidGrant(Object.setPrototypeOf({ ...grant }, {}));
  for (const person of [".", "..", "a/b", "a b", "x".repeat(257)])
    invalid({ ...request, person });
  for (const blockDigest of [
    "a".repeat(63),
    "a".repeat(65),
    "g".repeat(64),
    "A".repeat(64),
  ])
    invalid({ ...request, blockDigest });
  for (const grantRevision of [-1, 1.1, Infinity, Number.MAX_SAFE_INTEGER + 1])
    invalid({ ...request, grantRevision });
  const person = "x".repeat(256);
  expect(
    decideDeviceRead({ ...request, person }, { ...grant, person }, 100).allowed,
  ).toBe(true);
  expect(decideDeviceRead(request, grant, 102).reason).toBe("expired");
}, 1000);
