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
  expect(decideDeviceRead(request, grant, 100)).toEqual({
    allowed: true,
    reason: "allowed",
  });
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
  expect(decideDeviceRead(request, grant, NaN).allowed).toBe(false);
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
