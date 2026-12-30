import { expect, test } from "bun:test";
import {
  TrustStore,
  type OwnerApproval,
  type TrustRecord,
} from "../../src/core/trust/index.ts";

test("a project notes approval grants no operation effect and survives routing withdrawal independently", () => {
  const records = new Map<string, TrustRecord>();
  const trust = new TrustStore(records, () => true);
  const owner = {} as OwnerApproval;
  const notes = ["project-notes:write"];
  const routing = ["files:read"];
  trust.admit(owner, "ordinary");
  trust.grant(owner, "ordinary", notes);
  expect(records.get("ordinary")?.effects).toEqual(notes);
  expect(records.get("ordinary")?.noteScopes).toBeUndefined();
  trust.admit(owner, "code");
  trust.grant(owner, "code", routing, "route");
  expect(records.get("code")?.noteScopes).toBeUndefined();
  trust.grant(owner, "code", notes, undefined, "one");
  trust.grant(owner, "code", notes, undefined, "two");
  trust.admit(owner, "code");
  expect(records.get("code")).toEqual({
    admitted: true,
    effects: routing,
    readScopes: ["route"],
    noteScopes: ["one", "two"],
  });
  expect(records.get("changed")).toBeUndefined();
  expect(trust.withdraw(owner, "code", routing)).toBe(true);
  expect(records.get("code")?.noteScopes).toEqual(["one", "two"]);
  trust.grant(owner, "code", routing, "route");
  expect(trust.withdraw(owner, "code", notes)).toBe(true);
  expect(records.get("code")).toEqual({
    admitted: true,
    effects: routing,
    readScopes: ["route"],
  });
  expect(trust.withdraw(owner, "code", notes)).toBe(false);
}, 5000);
