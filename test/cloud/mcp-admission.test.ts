import { expect, test } from "bun:test";
import { instructions } from "../../src/blocks/cloud/mcp-admission.ts";
import { mcpSessions, memorySessions } from "../../cloud/src/mcp-session.ts";

const policy = { hardRules: [{ id: "review", text: "Require review." }] };
const scope = { principalId: "one", projectId: "project" };
const writes = [
  "issue_create",
  "issue_update",
  "issue_close",
  "issue_comment",
  "issue_claim",
  "issue_release",
  "decision_propose",
  "block_invoke",
  "block_register",
  "head_write",
  "memory_add",
  "memory_propose-forget",
  "submit_feedback",
];
const refused = {
  allowed: false,
  code: "ORIENT_REQUIRED",
  required: { op: "orient" },
  hardRules: policy.hardRules,
} as const;
const success = () => Promise.resolve({ ok: true, complete: true });

async function fixture() {
  let time = 0;
  const now = () => time;
  const store = memorySessions(now);
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const sessions = mcpSessions(store, key, now);
  const id = sessions.open(scope);
  async function orient(target = id) {
    const token = await sessions.orient(target, scope, policy, success);
    if (!token) throw new Error("Expected orientation grant");
    return token;
  }
  return {
    store,
    sessions,
    id,
    orient,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

test("initialize instructions include every mandate and active rule", () => {
  const text = instructions(policy);
  for (const part of [
    "Forge is the sole source of truth",
    "Orient first",
    "Keep no project state in native chat memory",
    "Write decisions and receipts back to Forge",
    "review: Require review.",
  ])
    expect(text).toContain(part);
}, 5000);

test("reads and orientation entry points leave a fresh session closed to every mutation", async () => {
  const { sessions, id, store } = await fixture();
  const before = store.get(id);
  for (const op of [
    "issue_show",
    "issue_list",
    "issue_orient",
    "orient_and_claim",
    "memory_search",
    "list_projects",
  ])
    expect(await sessions.check(id, scope, policy, op)).toEqual({
      allowed: true,
    });
  let effects = 0;
  for (const op of writes) {
    const result = await sessions.check(id, scope, policy, op);
    if (result.allowed) effects++;
    expect(result).toEqual(refused);
  }
  expect(effects).toBe(0);
  expect(store.get(id)).toBe(before);
}, 5000);

test("complete orientation allows known writes and unknown effects always fail closed", async () => {
  const { sessions, id, orient } = await fixture();
  const unknown = () => sessions.check(id, scope, policy, "future_tool");
  expect(await unknown()).toEqual({ allowed: false, code: "UNKNOWN_EFFECT" });
  const token = await orient();
  for (const op of writes)
    expect(await sessions.check(id, scope, policy, op)).toEqual({
      allowed: true,
    });
  expect(
    await sessions.check(id, scope, policy, "issue_update", token),
  ).toEqual({ allowed: true });
  expect(await unknown()).toEqual({ allowed: false, code: "UNKNOWN_EFFECT" });
}, 5000);

test("a grant cannot cross sessions, principals, projects or active rules", async () => {
  const { sessions, id, orient } = await fixture();
  const token = await orient();
  const other = sessions.open(scope);
  expect(await sessions.check(other, scope, policy, "issue_create")).toEqual(
    refused,
  );
  await orient(other);
  expect(
    await sessions.check(other, scope, policy, "issue_create", token),
  ).toEqual(refused);
  for (const wrong of [
    { ...scope, principalId: "two" },
    { ...scope, projectId: "other" },
  ])
    expect(
      await sessions.check(id, wrong, policy, "issue_create", token),
    ).toEqual(refused);
  const changed = {
    hardRules: [{ id: "review", text: "Require two reviews." }],
  };
  for (const supplied of [token, undefined])
    expect(
      await sessions.check(id, scope, changed, "issue_create", supplied),
    ).toEqual({ ...refused, ...changed });
  expect(
    await sessions.check(id, scope, policy, "issue_create", token),
  ).toEqual({ allowed: true });
}, 5000);

test("malformed, forged, replaced and expired tokens never fall back to session admission", async () => {
  const { sessions, id, orient, advance } = await fixture();
  const old = await orient();
  const token = await orient();
  for (const invalid of [
    "",
    old,
    (token.startsWith("0") ? "1" : "0") + token.slice(1),
  ])
    expect(
      await sessions.check(id, scope, policy, "issue_update", invalid),
    ).toEqual(refused);
  advance(60_000);
  expect(
    await sessions.check(id, scope, policy, "issue_update", token),
  ).toEqual(refused);
  advance(14 * 60_000);
  expect(await sessions.check(id, scope, policy, "issue_update")).toEqual(
    refused,
  );
  expect(await sessions.orient(id, scope, policy, success)).toBeUndefined();
}, 5000);

test("failed, partial, continued and throwing orientations revoke previous access", async () => {
  const { sessions, id, orient } = await fixture();
  for (const result of [
    { ok: false, complete: true },
    { ok: true, complete: false },
    { ok: true, complete: true, continuation: "next" },
  ]) {
    const token = await orient();
    expect(
      await sessions.orient(id, scope, policy, () => Promise.resolve(result)),
    ).toBeUndefined();
    expect(
      await sessions.check(id, scope, policy, "issue_close", token),
    ).toEqual(refused);
    expect(await sessions.check(id, scope, policy, "issue_close")).toEqual(
      refused,
    );
  }
  await orient();
  await expect(
    sessions.orient(id, scope, policy, () =>
      Promise.reject(new Error("failed")),
    ),
  ).rejects.toThrow("failed");
  expect(await sessions.check(id, scope, policy, "issue_close")).toEqual(
    refused,
  );
}, 5000);

test("a late success cannot undo a newer failed orientation", async () => {
  const { sessions, id, orient } = await fixture();
  await orient();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<{ ok: boolean; complete: boolean }>();
  const pending = sessions.orient(id, scope, policy, () => {
    started.resolve();
    return finish.promise;
  });
  await started.promise;
  expect(await sessions.check(id, scope, policy, "issue_create")).toEqual(
    refused,
  );
  await sessions.orient(id, scope, policy, () =>
    Promise.resolve({ ok: false, complete: false }),
  );
  finish.resolve(await success());
  expect(await pending).toBeUndefined();
  expect(await sessions.check(id, scope, policy, "issue_create")).toEqual(
    refused,
  );
}, 5000);

test("a pending token check cannot restore a grant revoked during verification", async () => {
  const { sessions, id, orient } = await fixture();
  const token = await orient();
  const checking = sessions.check(id, scope, policy, "issue_create", token);
  const failed = sessions.orient(id, scope, policy, () =>
    Promise.resolve({ ok: false, complete: false }),
  );
  expect(await checking).toEqual(refused);
  expect(await failed).toBeUndefined();
  expect(await sessions.check(id, scope, policy, "issue_create")).toEqual(
    refused,
  );
}, 5000);

test("session capacity preserves live grants and reclaims expired entries on open and lookup", async () => {
  const { sessions, store, id, orient, advance } = await fixture();
  advance(1);
  const live = sessions.open(scope);
  for (let i = 2; i < 1024; i++) sessions.open(scope);
  expect(() => sessions.open(scope)).toThrow("MCP session capacity reached");
  const token = await orient(live);
  expect(
    await sessions.check(live, scope, policy, "issue_update", token),
  ).toEqual({ allowed: true });
  advance(15 * 60_000 - 1);
  const replacement = sessions.open(scope);
  expect(store.get(id)).toBeUndefined();
  expect(() => sessions.open(scope)).toThrow("MCP session capacity reached");
  expect(await sessions.check(live, scope, policy, "issue_update")).toEqual({
    allowed: true,
  });
  advance(1);
  expect(store.get(replacement)).toBeDefined();
  expect(store.get(live)).toBeDefined();
  advance(15 * 60_000);
  expect(store.get(replacement)).toBeUndefined();
  expect(store.get(live)).toBeUndefined();
}, 5000);
