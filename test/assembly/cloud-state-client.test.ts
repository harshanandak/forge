import * as profile from "../../src/assembly/cloud-profile.ts";
import * as capture from "../../src/assembly/capture.ts";
import { saved, send } from "../../src/assembly/remote-edits.ts";
import { drainCommands } from "../../src/assembly/command-drain.ts";
import type { CommandOutbox } from "../../src/assembly/command-outbox.ts";
import {
  createStoredEditClient,
  cloudCommandPolicy,
} from "../../src/assembly/cloud-state-client.ts";
import { randomBytes } from "node:crypto";
import { spyOn, expect, setDefaultTimeout, test } from "bun:test";
import { parseStateInput } from "../../cloud/src/state-input.ts";
import { createCloudHttp } from "../../src/adapters/http/index.ts";
import type {
  CloudFetch,
  CommandResult,
  LeaseRefusalCode,
  LeaseResult,
  LeaseWriteBody,
} from "../../src/ports/cloud-http.ts";
import {
  createCloudLeaseClient,
  createCloudRecordClient,
  CloudRecordRefusal,
  type CloudLeaseClient,
} from "../../src/assembly/cloud-state-client.ts";
import { wireDeviceId } from "../../src/assembly/cloud-login.ts";
import {
  CREDENTIAL_FILE,
  cloudTokenHandle,
  cloudTokenReference,
  credentialStore,
  type CredentialEntry,
  type CredentialKey,
  type CredentialStore,
} from "../../src/assembly/cloud-profile.ts";
import type { ForgeHandleStore } from "../../src/ports/secret-provider.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { decideLease } from "../../src/contract/lease.ts";
import type { LeaseRecord } from "../../src/generated/types.ts";
import type { DeviceFiles } from "../../src/ports/device-files.ts";
import type {
  StateReadRequest,
  StateCommitRequest,
} from "../../src/ports/state-protocol.ts";
import {
  exitCode,
  failure as failEnvelope,
  respond,
} from "../../src/surface/result.ts";
import {
  entry,
  ORIGIN,
  OTHER_ORIGIN,
  OTHER_PROJECT_ID,
  PROJECT,
  PROJECT_ID,
} from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

const NOW = Date.UTC(2026, 10, 11);
const KEY: CredentialKey = {
  origin: ORIGIN,
  identity: PROJECT_ID,
  project: PROJECT,
};
const TOKEN = entry(NOW).token;
const SUBJECT = "issue:forge-1";
const holderOf = (session: string, device = "dev-1") => ({
  actor: { kind: "agent" as const, id: "a1" },
  session: { id: session, device, agent: "a1", harness: "claude" },
});
const LEASE: LeaseRecord = {
  subject: SUBJECT,
  holder: holderOf("s1"),
  generation: 3,
  expiresAt: "2026-11-11T12:00:00.000Z",
};
const base = { subject: SUBJECT, holder: holderOf("s1"), requestId: "req-1" };
const claim = { ...base, ttlMs: 60_000 };
const renew = { ...base, generation: 3, ttlMs: 60_000 };
const rel = { ...base, generation: 3 };
/** The adapter's success answer to any call: a lease for the lease routes, a result for a command. */
const OK = { kind: "ok" as const, lease: LEASE, result: LEASE };
const cmd = {
  requestId: "req-c",
  op: "issue.show",
  input: { id: "forge-1" },
  context: {
    actor: base.holder.actor,
    session: base.holder.session,
    project: { id: "ignored", root: "/home/u/repo" },
  },
};
const wireCmd = {
  ...cmd,
  context: { ...cmd.context, project: { id: PROJECT } },
};
type Run = (client: CloudLeaseClient) => Promise<unknown>;
const ops: [string, Run, unknown[]][] = [
  ["claim", (c) => c.claim(claim), [TOKEN, "claim", claim, undefined]],
  ["renew", (c) => c.renew(renew), [TOKEN, "renew", renew, undefined]],
  ["release", (c) => c.release(rel), [TOKEN, "release", rel, undefined]],
  ["holder", (c) => c.holder(SUBJECT), [TOKEN, SUBJECT, undefined]],
  ["command", (c) => c.command(cmd, () => true), [TOKEN, wireCmd, undefined]],
];

function memoryHandles() {
  const values = new Map<string, string>();
  const store: ForgeHandleStore = {
    backend: "memory",
    get: (name) => Promise.resolve(values.get(name)),
    set: (name, value) => {
      values.set(name, value);
      return Promise.resolve(true);
    },
    delete: (name) => {
      values.delete(name);
      return Promise.resolve(true);
    },
  };
  return { store, values };
}

function generatedToken(id: string) {
  return `fct_${id}.${randomBytes(32).toString("base64url")}`;
}

function referencedEntry() {
  const id = randomBytes(8).toString("hex");
  return {
    id,
    token: generatedToken(id),
    entry: entry(NOW, { id, token: cloudTokenReference(id) }),
  };
}

let touched = 0;
const never = (): never => {
  touched++;
  throw new Error("a local write was attempted");
};
/** The credential file in memory; every write, create and lock port fails if it is called. */
function filesWith(entries: CredentialEntry[], text?: string): DeviceFiles {
  const stored = Object.fromEntries(
    entries.map((e) => [`${e.origin}|${e.identity}|${e.project}`, e]),
  );
  const doc = text ?? JSON.stringify({ schema: 1, entries: stored });
  return {
    read: (name) => (name === CREDENTIAL_FILE ? doc : undefined),
    write: never,
    remove: never,
    lock: never,
    pin: never,
    scratch: never,
  };
}
function rig(
  options: {
    entries?: CredentialEntry[];
    text?: string;
    key?: CredentialKey;
    bound?: Partial<CredentialKey>;
    answer?: LeaseResult | CommandResult | Error;
    signal?: AbortSignal;
    handles?: CredentialStore["handles"];
  } = {},
) {
  const calls: unknown[][] = [];
  const answer: LeaseResult | CommandResult | Error = options.answer ?? OK;
  const reply = () =>
    answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  const record = (...args: unknown[]) => {
    calls.push(args);
    return reply() as Promise<never>;
  };
  const key = options.key ?? KEY;
  const http = {
    origin: options.bound?.origin ?? key.origin,
    project: options.bound?.project ?? key.project,
    leaseWrite: record,
    leaseHolder: record,
    command: record,
  };
  const credentials = credentialStore(
    filesWith(options.entries ?? [entry(NOW)], options.text),
    options.handles === undefined ? {} : { handles: options.handles },
  );
  const client = createCloudLeaseClient({
    key,
    credentials,
    now: () => NOW,
    http,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return { client, calls };
}
async function failureOf(run: () => Promise<unknown>): Promise<ForgeFailure> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    expect(JSON.stringify(error)).not.toMatch(/boom|fct_/);
    return error as ForgeFailure;
  }
  throw new Error("expected a ForgeFailure");
}
/** The exit the existing mapper gives this failure as a FAIL envelope. */
const exit = (failed: ForgeFailure) =>
  exitCode({ ok: false, status: "FAIL", error: failed.error, warnings: [] });

for (const [name, run, sent] of ops)
  test(`${name} resolves to the adapter's result and sends the stored token and the caller's exact input`, async () => {
    const { client, calls } = rig();
    expect(await run(client)).toEqual(LEASE);
    expect(calls).toEqual([sent]);
  }, 10_000);

test("a reference-backed credential sends the handle value and never the file reference", async () => {
  const referenced = referencedEntry();
  const handles = memoryHandles();
  await handles.store.set(cloudTokenHandle(referenced.id), referenced.token);
  const { client, calls } = rig({
    entries: [referenced.entry],
    handles: handles.store,
  });
  expect(await client.claim(claim)).toEqual(LEASE);
  expect(calls).toEqual([[referenced.token, "claim", claim, undefined]]);
  expect(JSON.stringify(calls)).not.toContain(
    cloudTokenReference(referenced.id),
  );
}, 10_000);

test("an inline credential still resolves when the handle store is unavailable", async () => {
  const id = randomBytes(8).toString("hex");
  const token = generatedToken(id);
  const locked = {
    kind: "unavailable" as const,
    reason: "the test store is locked",
    remedy: "unlock the test store or log in again",
  };
  const { client, calls } = rig({
    entries: [entry(NOW, { id, token })],
    handles: locked,
  });
  expect(await client.holder(SUBJECT)).toEqual(LEASE);
  expect(calls).toEqual([[token, SUBJECT, undefined]]);
}, 10_000);

test("a reference with an unavailable store is a typed failure before any request", async () => {
  const referenced = referencedEntry();
  const locked = {
    kind: "unavailable" as const,
    reason: "the test store is locked",
    remedy: "unlock the test store or log in again",
  };
  const { client, calls } = rig({
    entries: [referenced.entry],
    handles: locked,
  });
  const failed = await failureOf(() => client.claim(claim));
  expect(failed.error.code).toBe("UNAVAILABLE");
  expect(failed.error.message).toBe("the test store is locked");
  expect(failed.error.repair).toBe("unlock the test store or log in again");
  expect(calls).toEqual([]);
}, 10_000);

test("a missing handle is AUTH_REQUIRED and a malformed handle value is UNAVAILABLE before any request", async () => {
  const missing = referencedEntry();
  const emptyHandles = memoryHandles();
  const missingRun = rig({
    entries: [missing.entry],
    handles: emptyHandles.store,
  });
  expect(
    (await failureOf(() => missingRun.client.claim(claim))).error.code,
  ).toBe("AUTH_REQUIRED");
  expect(missingRun.calls).toEqual([]);

  const malformed = referencedEntry();
  const wrongHandles = memoryHandles();
  await wrongHandles.store.set(
    cloudTokenHandle(malformed.id),
    generatedToken(randomBytes(8).toString("hex")),
  );
  const wrongRun = rig({
    entries: [malformed.entry],
    handles: wrongHandles.store,
  });
  expect((await failureOf(() => wrongRun.client.claim(claim))).error.code).toBe(
    "UNAVAILABLE",
  );
  expect(wrongRun.calls).toEqual([]);
}, 10_000);

test("a handle read failure keeps the store's unavailable remedy and sends no request", async () => {
  const referenced = referencedEntry();
  const handles = memoryHandles();
  const refusing: ForgeHandleStore = {
    ...handles.store,
    get: () =>
      Promise.resolve({
        kind: "unavailable",
        reason: "the test store refused the read",
        remedy: "unlock the test store or log in again",
      }),
  };
  const { client, calls } = rig({
    entries: [referenced.entry],
    handles: refusing,
  });
  const failed = await failureOf(() => client.holder(SUBJECT));
  expect(failed.error.code).toBe("UNAVAILABLE");
  expect(failed.error.message).toBe("the test store refused the read");
  expect(failed.error.repair).toBe("unlock the test store or log in again");
  expect(calls).toEqual([]);
}, 10_000);

test("opted-in delivery policy is checked separately from the declared links output", async () => {
  const call = {
    ...cmd,
    op: "issue.links",
    includeDeliveryPolicy: true,
  } as const;
  const deliveryPolicy = {
    repository: "acme/forge",
    repositoryId: 42,
    baseBranch: "main",
  };
  const result = { records: [], deliveryPolicy };
  const { client, calls } = rig({ answer: { kind: "ok", result } });
  const checked: unknown[] = [];
  const value = await client.command(call, (links) => {
    checked.push(links);
    return true;
  });
  expect(checked).toEqual([{ records: [] }]);
  expect(value).toEqual(result);
  expect(calls).toEqual([
    [
      TOKEN,
      { ...wireCmd, op: "issue.links", includeDeliveryPolicy: true },
      undefined,
    ],
  ]);
  for (const reply of [
    { records: [] },
    { ...result, deliveryPolicy: { ...deliveryPolicy, repositoryId: 0 } },
    {
      ...result,
      deliveryPolicy: { ...deliveryPolicy, repository: "acme/forge\n" },
    },
  ]) {
    const { client } = rig({ answer: { kind: "ok", result: reply } });
    expect(
      (await failureOf(() => client.command(call, () => true))).error.code,
    ).toBe("UNAVAILABLE");
  }
}, 10_000);

test("holder keeps a null, a released and a lapsed record exactly as the adapter gave them", async () => {
  const released = { ...LEASE, releasedAt: "2026-11-11T11:00:00.000Z" };
  const lapsed = { ...LEASE, expiresAt: "2020-01-01T00:00:00.000Z" };
  for (const lease of [null, released, lapsed]) {
    const { client } = rig({ answer: { kind: "ok", lease } });
    expect(await client.holder(SUBJECT)).toEqual(lease);
  }
}, 10_000);

const aged = entry(NOW, { expiresAt: new Date(NOW - 1).toISOString() });
const keyed = (more: Partial<CredentialKey>) => ({ key: { ...KEY, ...more } });
const unusable: [string, Parameters<typeof rig>[0], string][] = [
  ["no stored credential", { entries: [] }, "AUTH_REQUIRED"],
  ["a locally expired credential", { entries: [aged] }, "AUTH_REQUIRED"],
  ["another origin", keyed({ origin: OTHER_ORIGIN }), "AUTH_REQUIRED"],
  ["another identity", keyed({ identity: OTHER_PROJECT_ID }), "AUTH_REQUIRED"],
  ["another project name", keyed({ project: "other" }), "AUTH_REQUIRED"],
  ["an unreadable credential file", { text: "not json" }, "ACCOUNT_INTEGRITY"],
];
for (const [what, options, code] of unusable)
  test(`${what} is ${code} before any request, on every operation, and exits 1`, async () => {
    for (const [, run] of ops) {
      const { client, calls } = rig(options);
      const failed = await failureOf(() => run(client));
      expect(failed.error.code).toBe(code);
      expect(exit(failed)).toBe(1);
      expect(calls).toHaveLength(0);
    }
  }, 10_000);

test("a transport bound to another origin or project than the credential key is refused before any request", async () => {
  for (const bound of [{ origin: OTHER_ORIGIN }, { project: "other" }])
    for (const [, run] of ops) {
      const { client, calls } = rig({ bound });
      const failed = await failureOf(() => run(client));
      expect(failed.error.code).toBe("INPUT_INVALID");
      expect(exit(failed)).toBe(6);
      expect(calls).toHaveLength(0);
    }
}, 10_000);

test("a holder whose device is not the credential's device is refused before any request", async () => {
  const other = holderOf("s1", "other-device");
  const writes: Run[] = [
    (c) => c.claim({ ...claim, holder: other }),
    (c) => c.renew({ ...renew, holder: other }),
    (c) => c.release({ ...rel, holder: other }),
  ];
  for (const run of writes) {
    const { client, calls } = rig();
    const failed = await failureOf(() => run(client));
    expect(failed.error.code).toBe("AUTH_DEVICE_MISMATCH");
    expect(exit(failed)).toBe(1);
    expect(calls).toHaveLength(0);
  }
}, 10_000);

test("a local device id that is hashed on the wire is compared and sent in its wire form", async () => {
  const local = "me@host";
  const wire = wireDeviceId(local);
  expect(wire).not.toBe(local);
  const entries = [entry(NOW, { localDevice: local, device: wire })];
  const { client, calls } = rig({ entries });
  await client.claim({ ...claim, holder: holderOf("s1", local) });
  const sent = calls[0]?.[2] as LeaseWriteBody;
  expect(sent.holder).toEqual(holderOf("s1", wire));
  const bad = await failureOf(() =>
    client.claim({ ...claim, holder: holderOf("s1", "dev-1") }),
  );
  expect(bad.error.code).toBe("AUTH_DEVICE_MISMATCH");
  expect(calls).toHaveLength(1);
}, 10_000);

test("two sessions on one device each keep their own session in the holder", async () => {
  const { client, calls } = rig();
  await client.claim({ ...claim, holder: holderOf("s1") });
  await client.claim({ ...claim, holder: holderOf("s2"), requestId: "req-2" });
  const holders = calls.map((c) => (c[2] as LeaseWriteBody).holder);
  expect(holders).toEqual([holderOf("s1"), holderOf("s2")]);
}, 10_000);

const refusals = (
  "LEASE_HELD LEASE_STALE LEASE_NOT_HELD LEASE_EXPIRED INPUT_CONFLICT " +
  "INPUT_INVALID AUTH_REQUIRED AUTH_INVALID AUTH_REVOKED AUTH_EXPIRED AUTH_DEVICE_MISMATCH"
).split(" ") as LeaseRefusalCode[];
const details = { ...LEASE, holder: holderOf("s9", "dev-9"), generation: 4 };
for (const code of refusals)
  test(`${code} keeps its code, its details and its exit, and never the token`, async () => {
    const leased = code.startsWith("LEASE_");
    const answer: LeaseResult = {
      kind: "refused",
      code,
      ...(leased ? { lease: details } : {}),
    };
    const want =
      leased || code === "INPUT_CONFLICT"
        ? 4
        : code === "INPUT_INVALID"
          ? 6
          : 1;
    for (const [, run] of ops) {
      const { client, calls } = rig({ answer });
      const failed = await failureOf(() => run(client));
      expect(failed.error.code).toBe(code);
      expect(failed.error.lease).toEqual(leased ? details : undefined);
      expect(exit(failed)).toBe(want);
      expect(calls).toHaveLength(1);
    }
  }, 10_000);

test("an adapter UNAVAILABLE or cancellation passes through after one request, and an unexpected error becomes UNAVAILABLE without its text", async () => {
  const error = (code: string, message = "x", more = {}) =>
    new ForgeFailure({ code, message, retry: "never", ...more });
  const inDetails = {
    expected: TOKEN,
    lease: { subject: SUBJECT, holder: holderOf(TOKEN) },
  };
  const cases: [Error, string][] = [
    [error("UNAVAILABLE"), "UNAVAILABLE"],
    [error("INVOCATION_CANCELLED"), "INVOCATION_CANCELLED"],
    [new Error(`boom ${TOKEN}`), "UNAVAILABLE"],
    [error("UNAVAILABLE", TOKEN), "UNAVAILABLE"],
    [error("UNAVAILABLE", "x", inDetails), "UNAVAILABLE"],
    [error("WEIRD_CODE", TOKEN, inDetails), "UNAVAILABLE"],
    [error("INVOCATION_CANCELLED", TOKEN, inDetails), "INVOCATION_CANCELLED"],
  ];
  for (const [answer, code] of cases)
    for (const [, run] of ops) {
      const { client, calls } = rig({ answer });
      const failed = await failureOf(() => run(client));
      expect(failed.error.code).toBe(code);
      expect(exit(failed)).toBe(1);
      expect(calls).toHaveLength(1);
    }
}, 10_000);

test("the caller's signal reaches the adapter, and an abort is a cancellation, never a retry", async () => {
  const early = new AbortController();
  for (const [, run] of ops) {
    const { client, calls } = rig({ signal: early.signal });
    await run(client);
    expect(calls[0]?.at(-1)).toBe(early.signal);
  }
  early.abort();
  for (const [, run] of ops) {
    const { client, calls } = rig({
      signal: early.signal,
      answer: new Error("x"),
    });
    const failed = await failureOf(() => run(client));
    expect(failed.error.code).toBe("INVOCATION_CANCELLED");
    expect(calls).toHaveLength(1);
  }
}, 10_000);

test("a caller replay after an uncertain write reuses the same request id and body unchanged", async () => {
  const answer = new ForgeFailure({
    code: "UNAVAILABLE",
    message: "x",
    retry: "never",
  });
  const { client, calls } = rig({ answer });
  await failureOf(() => client.renew(renew));
  await failureOf(() => client.renew(renew));
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]);
  expect((calls[1]?.[2] as LeaseWriteBody).requestId).toBe("req-1");
}, 10_000);

test("holder resolves while every local write, create and lock port fails if called", async () => {
  touched = 0;
  const { client } = rig();
  expect(await client.holder(SUBJECT)).toEqual(LEASE);
  expect(touched).toBe(0);
}, 10_000);

test("a command sends only requestId, op, input and the context, adds dryRun only when set, and never fills in the credential's device", async () => {
  const bare = {
    ...cmd,
    context: { actor: base.holder.actor, session: { id: "s1" } },
  };
  const withProject = {
    ...bare,
    context: { ...bare.context, project: { id: PROJECT } },
  };
  const cases = [
    [cmd, wireCmd],
    [
      { ...cmd, dryRun: true },
      { ...wireCmd, dryRun: true },
    ],
    [bare, withProject],
  ] as const;
  for (const [call, expected] of cases) {
    const { client, calls } = rig();
    await client.command(call, () => true);
    expect(calls).toEqual([[TOKEN, expected, undefined]]);
  }
  const { client, calls } = rig();
  await client.command(bare, () => true);
  expect(JSON.stringify(calls)).not.toContain("dev-1");
}, 10_000);

test("a command's named devices are sent in wire form, and a different device is refused before any request", async () => {
  const local = "me@host";
  const wire = wireDeviceId(local);
  const entries = [entry(NOW, { localDevice: local, device: wire })];
  const named = {
    ...cmd.context,
    device: { id: local },
    session: { id: "s1", device: local },
  };
  const good = rig({ entries });
  await good.client.command({ ...cmd, context: named }, () => true);
  const sent = (good.calls[0]?.[1] as { context: typeof named }).context;
  expect([sent.device.id, sent.session.device]).toEqual([wire, wire]);
  for (const context of [
    { ...cmd.context, session: { id: "s1", device: "other-device" } },
    { ...cmd.context, device: { id: "other-device" } },
  ]) {
    const { client, calls } = rig();
    const failed = await failureOf(() =>
      client.command({ ...cmd, context }, () => true),
    );
    expect(failed.error.code).toBe("AUTH_DEVICE_MISMATCH");
    expect(exit(failed)).toBe(1);
    expect(calls).toHaveLength(0);
  }
}, 10_000);

test("a result that fails the output schema, or a validator that throws, is UNAVAILABLE with the fixed message after one request", async () => {
  const seen: unknown[] = [];
  const bad = [
    (result: unknown) => {
      seen.push(result);
      return false;
    },
    (result: unknown) => {
      seen.push(result);
      throw new Error(`validator saw ${TOKEN}`);
    },
  ];
  for (const validate of bad) {
    const { client, calls } = rig();
    const failed = await failureOf(() => client.command(cmd, validate));
    expect(failed.error.code).toBe("UNAVAILABLE");
    expect(failed.error.message).toBe("The Forge cloud gave no usable answer.");
    expect(JSON.stringify(failed.error)).not.toContain("saw");
    expect(exit(failed)).toBe(1);
    expect(calls).toHaveLength(1);
  }
  expect(seen).toEqual([LEASE, LEASE]);
}, 10_000);

// A refused command carries the checked lease, blocker and repair details into the failure, as the local engine would.
const OWNED: LeaseRecord = {
  subject: SUBJECT,
  holder: holderOf("s9", "dev-9"),
  generation: 4,
  expiresAt: "2026-11-11T12:00:00.000Z",
};
const conflictOf = (lease: LeaseRecord) => ({
  subject: lease.subject,
  holder: lease.holder,
  generation: lease.generation,
  expiresAt: lease.expiresAt,
});
function localError(
  current: LeaseRecord | undefined,
  mode: "acquire" | "held",
  generation = 3,
) {
  const decision = decideLease(current, {
    mode,
    subject: SUBJECT,
    holder: holderOf("s1"),
    nowMs: NOW,
    generation,
  });
  if (decision.ok) throw new Error("the local engine granted the lease");
  return decision.error;
}
const refusedWith = (code: string, more: object) =>
  ({ kind: "refused", code, ...more }) as never;
const commandFailure = (answer: LeaseResult) =>
  failureOf(() => rig({ answer }).client.command(cmd, () => true));

test("a refused command's LEASE_HELD has fixed text and keeps the holder, generation and expiry", async () => {
  const answer = refusedWith("LEASE_HELD", { lease: conflictOf(OWNED) });
  const { client, calls } = rig({ answer });
  const failed = await failureOf(() => client.command(cmd, () => true));
  expect(exit(failed)).toBe(4);
  expect(failed.error.retry).toBe("reconcile_first");
  expect(failed.error).toEqual({
    ...localError(OWNED, "acquire"),
    message:
      "Another holder has the lease. Read the lease state to reconcile before retrying.",
  });
  expect(calls).toHaveLength(1);
}, 10_000);

test("a refused command's AUTH_REVOKED tells the caller to mint a replacement credential and reconnect", async () => {
  const failed = await commandFailure(refusedWith("AUTH_REVOKED", {}));
  expect(failed.error).toEqual({
    code: "AUTH_REVOKED",
    message:
      "The cloud credential was revoked. Mint a replacement device credential and reconnect this checkout.",
    retry: "never",
  });
  expect(exit(failed)).toBe(1);
}, 10_000);

test("a refused command's AUTH_DEVICE_MISMATCH keeps the server code and names the session check", async () => {
  const failed = await commandFailure(refusedWith("AUTH_DEVICE_MISMATCH", {}));
  expect(failed.error).toEqual({
    code: "AUTH_DEVICE_MISMATCH",
    message:
      "The cloud credential does not match the device or session. Check FORGE_DEVICE_ID and FORGE_SESSION against the minted credential, then reconnect.",
    retry: "never",
  });
  expect(exit(failed)).toBe(1);
}, 10_000);

const lapsed = { ...OWNED, expiresAt: "2026-11-10T00:00:00.000Z" };
const others: [string, LeaseRecord | undefined, "held", number][] = [
  ["LEASE_STALE", OWNED, "held", 3],
  ["LEASE_NOT_HELD", undefined, "held", 3],
  ["LEASE_NOT_HELD", OWNED, "held", 4],
  ["LEASE_EXPIRED", { ...lapsed, holder: holderOf("s1") }, "held", 4],
];
for (const [code, current, mode, generation] of others)
  test(`a refused command's ${code} keeps the local lease fields and retry posture${current === undefined ? " with only the subject" : ""}`, async () => {
    const want = localError(current, mode, generation);
    expect(want.code).toBe(code as never);
    const lease = want.lease;
    const failed = await commandFailure(refusedWith(code, { lease }));
    expect([failed.error.code, failed.error.retry, failed.error.lease]).toEqual(
      [want.code, want.retry, want.lease],
    );
    expect(exit(failed)).toBe(4);
    expect(failed.error.message).not.toContain(TOKEN);
  }, 10_000);

test("a refused command's CLAIM_BLOCKED keeps exactly the blocker edges, retry never, and no repair", async () => {
  const blockers = [
    { id: "forge-8" },
    { id: "forge-9", holder: holderOf("s9"), holderUnverified: true },
  ];
  const failed = await commandFailure(
    refusedWith("CLAIM_BLOCKED", { observed: { blockers } }),
  );
  expect(failed.error.observed).toEqual({ blockers });
  expect([failed.error.retry, failed.error.repair]).toEqual([
    "never",
    undefined,
  ]);
  expect(Object.keys(failed.error).sort()).toEqual([
    "code",
    "message",
    "observed",
    "retry",
  ]);
  expect(exit(failed)).toBe(1);
}, 10_000);

test("a refused command's INPUT_CONFLICT keeps a checked repair, and has none when the adapter gave none", async () => {
  const repair = `forge attempt select forge-1 --attempt <attempt-id> --reason "<why>"; or forge attempt select forge-1 --none --reason "<why>"`;
  const kept = await commandFailure(refusedWith("INPUT_CONFLICT", { repair }));
  expect([kept.error.repair, kept.error.retry, exit(kept)]).toEqual([
    repair,
    "never",
    4,
  ]);
  const bare = await commandFailure(refusedWith("INPUT_CONFLICT", {}));
  expect(Object.keys(bare.error).sort()).toEqual(["code", "message", "retry"]);
}, 10_000);

// A success answer that carries the presented token is refused wherever the string sits. Only that token
// counts: a different device-token-shaped value is ordinary text.
const NOT_USABLE = "The Forge cloud gave no usable answer.";
const ECHO = `before-${TOKEN}-after`;
const FOREIGN = `fct_bbbbbbbbbbbbbbbb.${"P".repeat(43)}`;
const withHolder = (session: string): LeaseRecord => ({
  ...LEASE,
  holder: holderOf(session),
});

for (const [name, run] of ops)
  test(`${name} refuses a success answer that carries the presented token as the fixed UNAVAILABLE after one request`, async () => {
    const echoed = withHolder(ECHO);
    const answer = { kind: "ok" as const, lease: echoed, result: echoed };
    const { client, calls } = rig({ answer });
    const failed = await failureOf(() => run(client));
    expect(failed.error).toMatchObject({
      code: "UNAVAILABLE",
      message: NOT_USABLE,
    });
    expect(JSON.stringify(failed)).not.toContain(TOKEN);
    expect(exit(failed)).toBe(1);
    expect(calls).toHaveLength(1);
  }, 10_000);

for (const [where, result] of [
  ["a top-level string", { title: ECHO }],
  ["a string in a list", { id: "forge-1", labels: ["a", ECHO] }],
  ["a string deep in objects and lists", { items: [{ notes: [{ b: ECHO }] }] }],
  [
    "a property name deep in objects",
    { items: [{ notes: [{ [TOKEN]: "x" }] }] },
  ],
] as const)
  test(`a command result with the token in ${where} is refused as the fixed UNAVAILABLE`, async () => {
    const { client, calls } = rig({
      answer: { kind: "ok", lease: LEASE, result } as never,
    });
    const failed = await failureOf(() => client.command(cmd, () => true));
    expect(failed.error).toMatchObject({
      code: "UNAVAILABLE",
      message: NOT_USABLE,
    });
    expect(JSON.stringify(failed)).not.toContain("before-");
    expect(exit(failed)).toBe(1);
    expect(calls).toHaveLength(1);
  }, 10_000);

for (const [name, run] of ops)
  test(`${name} returns a success answer that holds only a different device token unchanged`, async () => {
    const other = withHolder(FOREIGN);
    const answer = { kind: "ok" as const, lease: other, result: other };
    const { client } = rig({ answer });
    expect(await run(client)).toEqual(other);
  }, 10_000);

/** The real adapter over a scripted body, so the wire text is decoded the way a response is. */
function wired(text: string, status = 200) {
  const bodies: string[] = [];
  const fetch: CloudFetch = () => {
    bodies.push(text);
    return Promise.resolve(
      new Response(text, {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  const http = createCloudHttp({
    commandPolicy: cloudCommandPolicy,
    origin: ORIGIN,
    project: PROJECT,
    fetch,
  });
  const client = createCloudLeaseClient({
    key: KEY,
    credentials: credentialStore(filesWith([entry(NOW)])),
    now: () => NOW,
    http,
  });
  return { client, bodies };
}
const deliveryReason = "receipt.delivery_mismatch";
const claimTtlReason = "claim.ttl_exceeds_token";
const storeReason = "store.unregistered_table";
const deliveryMessage =
  "Add or correct the newest delivers link so it points to the pull request being closed in the admitted repository.";
const claimTtlMessage =
  "The claim duration (--ttl-seconds) exceeds the device token expiry. Pass a smaller --ttl-seconds or mint a longer-lived token.";
const storeMessage =
  "The cloud project contains an unregistered storage table. Ask the project owner to inspect the store.";
const invalidMessage = "The Forge cloud rejected the command input.";
const approvalMessage =
  "Owner approval is still required. Run lane resume without an approval to get a new request.";
const hostile = "\u001b[31m\nFAKE PROMPT";

for (const [name, op, code, reasonId, message, expectedExit] of [
  [
    "delivery reason",
    "issue.close",
    "INPUT_INVALID",
    deliveryReason,
    deliveryMessage,
    6,
  ],
  [
    "claim ttl reason",
    "issue.claim",
    "INPUT_INVALID",
    claimTtlReason,
    claimTtlMessage,
    6,
  ],
  [
    "store reason",
    "issue.create",
    "INPUT_INVALID",
    storeReason,
    storeMessage,
    6,
  ],
  ...(
    [
      ["approval with an unknown ID", "__proto__"],
      ["approval with a mismatched ID", deliveryReason],
      ["approval with a null ID", null],
    ] as const
  ).map(
    ([name, reasonId]) =>
      [
        name,
        "lane.resume",
        "APPROVAL_REQUIRED",
        reasonId,
        approvalMessage,
        1,
      ] as const,
  ),
  ["hostile ID", "issue.close", "INPUT_INVALID", hostile, invalidMessage, 6],
  [
    "prototype key",
    "issue.close",
    "INPUT_INVALID",
    "__proto__",
    invalidMessage,
    6,
  ],
  [
    "constructor key",
    "issue.close",
    "INPUT_INVALID",
    "constructor",
    invalidMessage,
    6,
  ],
  [
    "object method",
    "issue.close",
    "INPUT_INVALID",
    "toString",
    invalidMessage,
    6,
  ],
  [
    "case variant",
    "issue.close",
    "INPUT_INVALID",
    "Receipt.delivery_mismatch",
    invalidMessage,
    6,
  ],
  [
    "trailing space",
    "issue.close",
    "INPUT_INVALID",
    deliveryReason + " ",
    invalidMessage,
    6,
  ],
  [
    "absent ID from an old Worker",
    "issue.close",
    "INPUT_INVALID",
    undefined,
    invalidMessage,
    6,
  ],
  [
    "wrong operation",
    "issue.show",
    "INPUT_INVALID",
    deliveryReason,
    invalidMessage,
    6,
  ],
  [
    "store reason on a read",
    "issue.show",
    "INPUT_INVALID",
    storeReason,
    invalidMessage,
    6,
  ],
  [
    "wrong code",
    "issue.close",
    "NOT_FOUND",
    deliveryReason,
    "The requested item was not found in the Forge cloud.",
    3,
  ],
] as const)
  test(`a cloud refusal with ${name} displays only its local message`, async () => {
    const { client, bodies } = wired(
      JSON.stringify({
        ok: false,
        status: "FAIL",
        error: { code, message: hostile, retry: "never", reasonId },
        warnings: [],
      }),
      code === "APPROVAL_REQUIRED" ? 409 : code === "NOT_FOUND" ? 404 : 400,
    );
    const failed = await failureOf(() =>
      client.command(
        op === "lane.resume" ? RESUME_CALL : { ...cmd, op },
        () => true,
      ),
    );
    const envelope = {
      ok: false as const,
      op,
      status: "FAIL" as const,
      error: failed.error,
      warnings: [],
    };
    const json = respond(envelope);
    const text = respond(envelope, true);
    expect(json.exitCode).toBe(expectedExit);
    expect(text.exitCode).toBe(expectedExit);
    expect(failed.error.retry).toBe("never");
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(json.stdout)).toEqual({
      ...envelope,
      error: {
        code,
        message,
        retry: "never",
        disposition: { retry: "unsafe" },
      },
    });
    expect(text.stdout).toBe(
      `ok: false\nop: ${op}\nstatus: FAIL\nerror:\n  code: ${code}\n  message: ${message}\n  retry: never\n  disposition:\n    retry: unsafe\nwarnings:\n\n`,
    );
  }, 10_000);

for (const [name, op, code, reasonId, input, message] of [
  [
    "stop",
    "lane.stop",
    "INPUT_INVALID",
    "lane.stop_unsupported",
    {},
    "lane.stop is not supported yet on this connected project. Nothing was stopped. An administrator can revoke a device token to block further requests with it.",
  ],
  [
    "dispatch",
    "lane.dispatch",
    "INPUT_INVALID",
    "lane.dispatch_unsupported",
    {},
    "lane.dispatch is not supported yet on this connected project. Nothing was dispatched.",
  ],
  [
    "resume",
    "lane.resume",
    "INPUT_INVALID",
    "lane.resume_unsupported",
    {},
    "lane.resume is not supported yet on this connected project. Nothing was resumed.",
  ],
  [
    "wrong lane",
    "lane.resume",
    "INPUT_INVALID",
    "lane.stop_unsupported",
    {},
    invalidMessage,
  ],
  [
    "open PR close",
    "issue.close",
    "INPUT_CONFLICT",
    "receipt.pr_open",
    { id: "forge-1", pr: 490 },
    "Pull request #490 is not merged (it is open)",
  ],
  [
    "closed-unmerged PR close",
    "issue.close",
    "INPUT_CONFLICT",
    "receipt.pr_closed_unmerged",
    { id: "forge-1", pr: 490 },
    "Pull request #490 is not merged (it was closed without merging)",
  ],
  [
    "open PR reason on wrong op",
    "issue.show",
    "INPUT_CONFLICT",
    "receipt.pr_open",
    { id: "forge-1" },
    "The request conflicts with current cloud state.",
  ],
  [
    "open PR reason on wrong code",
    "issue.close",
    "INPUT_INVALID",
    "receipt.pr_open",
    { id: "forge-1", pr: 490 },
    invalidMessage,
  ],
] as const)
  test(`command refusal (${name}) uses only the checked local message`, async () => {
    const { client, bodies } = wired(
      JSON.stringify({
        ok: false,
        status: "FAIL",
        error: { code, message: hostile, retry: "never", reasonId },
        warnings: [],
      }),
      code === "INPUT_CONFLICT" ? 409 : 400,
    );
    const failed = await failureOf(() =>
      client.command({ ...cmd, op, input }, () => true),
    );
    expect(bodies).toHaveLength(1);
    expect(failed.error).toEqual({
      code,
      message,
      retry: "never",
    });
  }, 10_000);

/** The six characters backslash, u, 0, 0, 6, 6 followed by "ct_": a JSON escape of the first letter of the token prefix. */
const ESCAPED_FCT = String.raw`\u0066ct_`;
const escaped = (value: unknown) =>
  JSON.stringify(value).replace(TOKEN, `${ESCAPED_FCT}${TOKEN.slice(4)}`);
const ESCAPED_ROWS: [string, string, Run][] = [
  [
    "a command result",
    escaped({
      ok: true,
      op: "issue.show",
      status: "OK",
      result: { id: "forge-1", title: ECHO },
      warnings: [],
    }),
    (c) => c.command(cmd, () => true),
  ],
  [
    "a command result with the token as a property name",
    escaped({
      ok: true,
      op: "issue.show",
      status: "OK",
      result: { id: "forge-1", value: { [TOKEN]: "x" } },
      warnings: [],
    }),
    (c) => c.command(cmd, () => true),
  ],
  [
    "a holder lease",
    escaped({ ok: true, value: withHolder(ECHO) }),
    (c) => c.holder(SUBJECT),
  ],
  [
    "a claimed lease",
    escaped({ ok: true, value: withHolder(ECHO) }),
    (c) => c.claim(claim),
  ],
];
for (const [what, text, run] of ESCAPED_ROWS)
  test(`${what} that spells the token with a JSON escape on the wire is refused as the fixed UNAVAILABLE`, async () => {
    expect(text).toContain(ESCAPED_FCT);
    expect(ESCAPED_FCT).toHaveLength(9);
    expect(text).not.toContain(TOKEN);
    const { client, bodies } = wired(text);
    const failed = await failureOf(() => run(client));
    expect(failed.error).toMatchObject({
      code: "UNAVAILABLE",
      message: NOT_USABLE,
    });
    expect(exit(failed)).toBe(1);
    expect(bodies).toHaveLength(1);
  }, 10_000);

const APPROVAL_REQUEST = "00000000-0000-4000-8000-000000000008";
const APPROVAL_RESULT = {
  request: APPROVAL_REQUEST,
  scope: { all: true },
  expiresAt: "2026-11-11T00:10:00.000Z",
};
const RESUME_CALL = { ...cmd, op: "lane.resume", input: { all: true } };
const approvalBody = (result: unknown) =>
  JSON.stringify({
    ok: false,
    op: "lane.resume",
    status: "FAIL",
    error: {
      code: "APPROVAL_REQUIRED",
      message: "Fresh owner approval is required",
      retry: "never",
    },
    result,
    warnings: [],
  });

test("the cloud command client carries a checked approval failure with its request and local ask", async () => {
  const { client, bodies } = wired(approvalBody(APPROVAL_RESULT), 409);
  const checked: unknown[] = [];
  const failed = await failureOf(() =>
    client.command(RESUME_CALL, (value) => {
      checked.push(value);
      return true;
    }),
  );
  expect(failed.error.code).toBe("APPROVAL_REQUIRED");
  expect((failed as ForgeFailure & { result?: unknown }).result).toEqual({
    ...APPROVAL_RESULT,
    ask: `Resume all stopped lanes in Forge project ${PROJECT}? Forge can dispatch work and start spending calls and time again. Please reply here before 2026-11-11 00:10 UTC.`,
  });
  expect(checked).toEqual([APPROVAL_RESULT]);
  expect(exit(failed)).toBe(1);
  expect(bodies).toHaveLength(1);
}, 10_000);

for (const [name, result, validate] of [
  ["schema refusal", APPROVAL_RESULT, () => false],
  [
    "throwing validator",
    APPROVAL_RESULT,
    () => {
      throw new Error("invalid result");
    },
  ],
  [
    "foreign origin",
    {
      ...APPROVAL_RESULT,
      url: `${OTHER_ORIGIN}/lane-approval/${APPROVAL_REQUEST}`,
    },
    () => true,
  ],
  [
    "insecure link",
    {
      ...APPROVAL_RESULT,
      url: `http://forge.example.test/lane-approval/${APPROVAL_REQUEST}`,
    },
    () => true,
  ],
  [
    "wrong path",
    { ...APPROVAL_RESULT, url: `${ORIGIN}/login/${APPROVAL_REQUEST}` },
    () => true,
  ],
  [
    "token echo",
    {
      ...APPROVAL_RESULT,
      url: `${ORIGIN}/lane-approval/${APPROVAL_REQUEST}?value=${TOKEN}`,
    },
    () => true,
  ],
] as const)
  test(`the cloud command client refuses approval metadata on ${name}`, async () => {
    const { client, bodies } = wired(approvalBody(result), 409);
    const failed = await failureOf(() => client.command(RESUME_CALL, validate));
    expect(failed.error).toMatchObject({
      code: "UNAVAILABLE",
      message: NOT_USABLE,
    });
    expect(
      (failed as ForgeFailure & { result?: unknown }).result,
    ).toBeUndefined();
    expect(bodies).toHaveLength(1);
  }, 10_000);

const CAPABILITY = {
  version: 1 as const,
  namespace: "forge/memory",
  context: { ...cmd.context, project: { id: PROJECT_ID, root: "/repo" } },
};
const READ: StateReadRequest = {
  ...CAPABILITY,
  kind: "read",
  operation: "memory.show",
  policyRevision: "discover",
  query: { kind: "get", key: "proof" },
};
const COMMIT: StateCommitRequest = {
  ...CAPABILITY,
  kind: "commit",
  operation: "memory.add",
  policyRevision: "policy-1",
  requestId: "record-request",
  input: { proof: true },
  readVersion: { epoch: "epoch-1", revision: 0 },
  readSet: [],
  entries: [{ key: "proof", value: { proof: true }, expectRevision: 0 }],
};
const facts = {
  version: 1 as const,
  project: PROJECT,
  namespace: READ.namespace,
  policyRevision: "policy-1",
  readVersion: { epoch: "epoch-1", revision: 0 },
};
const recordAnswer = (commit: boolean) => ({
  ok: true,
  status: "OK",
  warnings: [],
  result: commit
    ? {
        ...facts,
        readVersion: { epoch: "epoch-1", revision: 1 },
        requestId: COMMIT.requestId,
        result: null,
        records: [
          {
            namespace: READ.namespace,
            key: "proof",
            revision: 1,
            value: { proof: true },
            updatedAt: new Date(NOW).toISOString(),
            updatedBy: base.holder.actor,
          },
        ],
      }
    : { ...facts, result: { kind: "get" as const, record: null } },
});
/** One injected transport; the real adapter checks every answer, with a read-only credential store. */
function recordRig(
  options: {
    key?: CredentialKey;
    bound?: Partial<CredentialKey>;
    entries?: CredentialEntry[];
    response?: unknown;
    status?: number;
    lost?: boolean;
    abortAfterSend?: AbortController;
    signal?: AbortSignal;
  } = {},
) {
  const calls: { url: string; body: unknown }[] = [];
  const files = filesWith(options.entries ?? [entry(NOW)]);
  let lookups = 0;
  const credentials = credentialStore(files);
  const before = files.read(CREDENTIAL_FILE);
  const http = createCloudHttp({
    commandPolicy: cloudCommandPolicy,
    origin: options.bound?.origin ?? ORIGIN,
    project: options.bound?.project ?? PROJECT,
    fetch: (url, init) => {
      expect(init.headers.authorization).toBe(`Bearer ${TOKEN}`);
      const body = parseStateInput(init.body!);
      calls.push({ url, body });
      if (options.lost) throw new Error(`lost reply ${TOKEN}`);
      const response = new Response(
        JSON.stringify(
          options.response ?? recordAnswer(body.kind === "commit"),
        ),
        {
          status: options.status ?? 200,
          headers: { "content-type": "application/json" },
        },
      );
      options.abortAfterSend?.abort();
      return Promise.resolve(response);
    },
  });
  const client = createCloudRecordClient({
    key: options.key ?? KEY,
    credentials: {
      lookup: (key, now) => {
        lookups++;
        return credentials.lookup(key, now);
      },
    },
    now: () => NOW,
    http,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return {
    client,
    calls,
    lookups: () => lookups,
    unchanged: () => expect(files.read(CREDENTIAL_FILE)).toBe(before),
  };
}
const recordOps = ["read", "commit"] as const;
for (const phase of ["send", "missing", "context", "abort"] as const)
  test(`record dispatch principal callback: ${phase}`, async () => {
    const controller = new AbortController();
    if (phase === "abort") controller.abort();
    const r = recordRig({
      signal: controller.signal,
      ...(phase === "missing" ? { entries: [] } : {}),
    });
    const observed: string[] = [];
    const call =
      phase === "context"
        ? {
            ...COMMIT,
            context: { ...COMMIT.context, device: { id: "other-device" } },
          }
        : COMMIT;
    const result = r.client.commit(call, (id) => {
      expect(r.calls).toHaveLength(0);
      observed.push(id);
    });
    if (phase === "send") await result;
    else await failureOf(() => result);
    expect(observed).toEqual(phase === "send" ? [entry(NOW).id] : []);
    expect(r.calls).toHaveLength(phase === "send" ? 1 : 0);
    expect(r.lookups()).toBe(1);
  });
for (const op of recordOps) {
  const call = op === "read" ? READ : COMMIT;
  const run = (r: ReturnType<typeof recordRig>, context = call.context) =>
    op === "read"
      ? r.client.read({ ...READ, context })
      : r.client.commit({ ...COMMIT, context });
  test(`record ${op}: matching binding returns only checked server facts (OK/0)`, async () => {
    const r = recordRig();
    expect(await run(r)).toEqual(recordAnswer(op === "commit").result);
    expect(r.calls[0]?.url).toBe(`${ORIGIN}/p/${PROJECT}/state/${op}`);
    expect((r.calls[0]?.body as StateReadRequest).context).toEqual({
      ...call.context,
      project: { id: PROJECT },
    });
    r.unchanged();
  });
  const mismatches: [string, Parameters<typeof recordRig>[0], string][] = [
    ["origin", { bound: { origin: OTHER_ORIGIN } }, "INPUT_INVALID"],
    ["project", { bound: { project: "other" } }, "INPUT_INVALID"],
    [
      "credential origin",
      {
        key: { ...KEY, origin: OTHER_ORIGIN },
        bound: { origin: OTHER_ORIGIN },
      },
      "AUTH_REQUIRED",
    ],
    ["identity", keyed({ identity: OTHER_PROJECT_ID }), "AUTH_REQUIRED"],
    [
      "credential project",
      { key: { ...KEY, project: "other" }, bound: { project: "other" } },
      "AUTH_REQUIRED",
    ],
    ["missing credential", { entries: [] }, "AUTH_REQUIRED"],
    ["expired credential", { entries: [aged] }, "AUTH_REQUIRED"],
  ];
  for (const [name, options, code] of mismatches)
    test(`record ${op}: ${name} mismatch is FAIL before send`, async () => {
      const r = recordRig(options);
      const failed = await failureOf(() => run(r));
      expect([failed.error.code, exit(failed)]).toEqual([
        code,
        code === "INPUT_INVALID" ? 6 : 1,
      ]);
      expect(r.calls).toHaveLength(0);
      r.unchanged();
    });
  for (const context of [
    { ...call.context, device: { id: "other-device" } },
    { ...call.context, session: { id: "s1", device: "other-device" } },
  ])
    test(`record ${op}: wrong named device ${JSON.stringify(context.device)} is FAIL/1 before send`, async () => {
      const r = recordRig();
      const failed = await failureOf(() => run(r, context));
      expect([failed.error.code, exit(failed)]).toEqual([
        "AUTH_DEVICE_MISMATCH",
        1,
      ]);
      expect(r.calls).toHaveLength(0);
      r.unchanged();
    });
  test(`record ${op}: local device maps to wire device without adding absent devices`, async () => {
    const local = "me@host",
      device = wireDeviceId(local);
    const r = recordRig({
      entries: [entry(NOW, { localDevice: local, device })],
    });
    await run(r, {
      actor: base.holder.actor,
      device: { id: local },
      session: { id: "s1", device: local },
    });
    expect((r.calls[0]?.body as StateReadRequest).context).toEqual({
      actor: base.holder.actor,
      device: { id: device },
      session: { id: "s1", device },
      project: { id: PROJECT },
    });
    r.unchanged();
  });
  const refusal = (status: number, code: string) => ({
    status,
    response: failEnvelope(code, "server diagnostic"),
  });
  const late = new AbortController();
  const badReplies: [
    string,
    Parameters<typeof recordRig>[0],
    string,
    number,
  ][] = [
    ["revoked", refusal(401, "AUTH_REVOKED"), "AUTH_REVOKED", 1],
    ["conflict", refusal(409, "REVISION_CONFLICT"), "REVISION_CONFLICT", 4],
    ["server unavailable", refusal(503, "UNAVAILABLE"), "UNAVAILABLE", 1],
    ["unknown refusal", refusal(418, "UNKNOWN"), "UNAVAILABLE", 1],
    ["lost reply", { lost: true }, "UNAVAILABLE", 1],
    [
      "post-send abort",
      { signal: late.signal, abortAfterSend: late },
      op === "commit" ? "UNAVAILABLE" : "INVOCATION_CANCELLED",
      1,
    ],
    [
      "token echo",
      { response: { ...recordAnswer(op === "commit"), leaked: TOKEN } },
      "UNAVAILABLE",
      1,
    ],
  ];
  for (const [name, options, code, wantExit] of badReplies)
    test(`record ${op}: ${name} returns FAIL without raw text or another send`, async () => {
      const r = recordRig(options);
      const failed = await failureOf(() => run(r));
      expect([failed.error.code, exit(failed)]).toEqual([code, wantExit]);
      expect(failed instanceof CloudRecordRefusal).toBe(
        name === "revoked" ||
          name === "conflict" ||
          name === "server unavailable",
      );
      expect(JSON.stringify(failed)).not.toMatch(
        /server diagnostic|lost reply|fct_/,
      );
      if (
        op === "commit" &&
        code === "UNAVAILABLE" &&
        name !== "server unavailable"
      ) {
        expect(failed.error.retry).toBe("reconcile_first");
        expect(failed.error.message).toMatch(/reconciliation required/i);
      }
      expect(r.calls).toHaveLength(1);
      r.unchanged();
    });
  test(`record ${op}: cancellation before send preserves its safe code`, async () => {
    const controller = new AbortController();
    controller.abort();
    const r = recordRig({ signal: controller.signal });
    const failed = await failureOf(() => run(r));
    expect(failed.error.code).toBe("INVOCATION_CANCELLED");
    expect(r.calls).toHaveLength(0);
    r.unchanged();
  });
}

test("record fixture refuses a commit carrying a read query", async () => {
  const r = recordRig();
  const bad = { ...COMMIT, query: READ.query };
  const failed = await failureOf(() => r.client.commit(bad));
  expect(failed.error.code).toBe("UNAVAILABLE");
  expect(r.calls).toHaveLength(0);
});

test("legacy lease capacity and unsafe storage diagnostics remain actionable", async () => {
  for (const message of [
    "x".repeat(2001),
    "bad\nline",
    "Storage limit at /home/alice/private checkout (work)/state",
    "Storage limit at C:\\Users\\alice\\private checkout\\state",
    "fct_" + "a".repeat(16) + "." + "b".repeat(43),
    "",
  ]) {
    const { client } = wired(
      JSON.stringify({
        ok: false,
        error: { code: "STORAGE_LIMIT_EXCEEDED", message, retry: "never" },
      }),
      503,
    );
    expect(
      (await failureOf(() => client.command(cmd, () => true))).error.message,
    ).toBe("Project storage limit exceeded");
  }
  const { client } = wired(
    JSON.stringify({
      ok: false,
      error: {
        code: "STORAGE_LIMIT_EXCEEDED",
        message: "This project's history is full: leases 17 of 16.",
        retry: "never",
        observed: {
          dimension: "leases",
          usedBytes: 17,
          limitBytes: 16,
          buckets: 32,
          fillBytes: 131072,
        },
      },
    }),
    503,
  );
  expect(
    (await failureOf(() => client.command(cmd, () => true))).error,
  ).toEqual({
    code: "STORAGE_LIMIT_EXCEEDED",
    message:
      "Too many live claims (limit 16). Release one with forge issue release <id> and retry.",
    retry: "reconcile_first",
  });
}, 30000);

test("a bare serve refusal maps STORAGE_LIMIT_EXCEEDED through a command", async () => {
  const { client, bodies } = wired(
    JSON.stringify({
      ok: false,
      error: {
        code: "STORAGE_LIMIT_EXCEEDED",
        message: "SERVER-WORDS",
        retry: "never",
      },
    }),
    503,
  );
  const failed = await failureOf(() => client.command(cmd, () => true));
  expect(failed.error).toEqual({
    code: "STORAGE_LIMIT_EXCEEDED",
    message: "SERVER-WORDS",
    retry: "never",
  });
  expect(exit(failed)).toBe(1);
  expect(bodies).toHaveLength(1);
}, 10_000);

test("a bare server INTERNAL becomes the outage code", async () => {
  const { client, bodies } = wired(
    JSON.stringify({ ok: false, error: { code: "INTERNAL" } }),
    500,
  );
  const failed = await failureOf(() => client.command(cmd, () => true));
  expect(failed.error).toEqual({
    code: "UNAVAILABLE",
    message: "The Forge cloud had an internal error.",
    retry: "safe",
  });
  expect(exit(failed)).toBe(1);
  expect(bodies).toHaveLength(1);
}, 10_000);

for (const [code, retry, message] of [
  [
    "QUOTA_EXHAUSTED",
    "safe",
    "Durable Object daily quota exhausted; retry after 00:00 UTC",
  ],
  ["STORAGE_LIMIT_EXCEEDED", "never", "SERVER-WORDS"],
] as const) {
  for (const route of [
    "command",
    "read",
    "commit",
    "claim",
    "holder",
  ] as const) {
    test(`HTTP storage refusal ${code} survives ${route} with retry guidance`, async () => {
      const typed =
        route === "command" || route === "read" || route === "commit";
      const http = createCloudHttp({
        commandPolicy: cloudCommandPolicy,
        origin: KEY.origin,
        project: KEY.project,
        fetch: () =>
          Promise.resolve(
            Response.json(
              {
                ok: false,
                ...(typed ? { status: "FAIL", warnings: [] } : {}),
                error: { code, message: "SERVER-WORDS", retry },
              },
              { status: 503 },
            ),
          ),
      });
      const options = {
        key: KEY,
        http,
        now: () => NOW,
        credentials: credentialStore(filesWith([entry(NOW)])),
      };
      const lease = createCloudLeaseClient(options);
      const records = createCloudRecordClient(options);
      const failed = await failureOf(() =>
        route === "command"
          ? lease.command(cmd, () => true)
          : route === "read"
            ? records.read(READ)
            : route === "commit"
              ? records.commit(COMMIT)
              : route === "claim"
                ? lease.claim(claim)
                : lease.holder(SUBJECT),
      );
      expect(exit(failed)).toBe(1);
      expect(failed.error).toEqual({ code, message, retry });
    }, 30_000);
  }
}

for (const [retryAfterHeader, expectedMessage] of [
  [
    "17",
    "The Forge cloud rate limit was reached. Wait 17 seconds and try again.",
  ],
  ["1", "The Forge cloud rate limit was reached. Wait 1 second and try again."],
  [
    "61",
    "The Forge cloud rate limit was reached. Wait up to a minute and try again.",
  ],
  [
    undefined,
    "The Forge cloud rate limit was reached. Wait up to a minute and try again.",
  ],
] as const) {
  test(`HTTP 429 RATE_LIMITED reaches caller as safe retry (Retry-After: ${retryAfterHeader ?? "none"})`, async () => {
    const http = createCloudHttp({
      commandPolicy: cloudCommandPolicy,
      origin: KEY.origin,
      project: KEY.project,
      fetch: () =>
        Promise.resolve(
          Response.json(
            {
              ok: false,
              status: "FAIL",
              warnings: [],
              error: {
                code: "RATE_LIMITED",
                message: "SERVER-WORDS",
                retry: "safe",
              },
            },
            {
              status: 429,
              headers:
                retryAfterHeader === undefined
                  ? {}
                  : { "Retry-After": retryAfterHeader },
            },
          ),
        ),
    });
    const lease = createCloudLeaseClient({
      key: KEY,
      http,
      now: () => NOW,
      credentials: credentialStore(filesWith([entry(NOW)])),
    });
    const failed = await failureOf(() => lease.command(cmd, () => true));
    expect(exit(failed)).toBe(1);
    expect(failed.error).toEqual({
      code: "RATE_LIMITED",
      message: expectedMessage,
      retry: "safe",
    });
  }, 30_000);
}

test("HTTP 503 RATE_LIMITED is still refused as malformed UNAVAILABLE", async () => {
  const http = createCloudHttp({
    commandPolicy: cloudCommandPolicy,
    origin: KEY.origin,
    project: KEY.project,
    fetch: () =>
      Promise.resolve(
        Response.json(
          {
            ok: false,
            status: "FAIL",
            warnings: [],
            error: {
              code: "RATE_LIMITED",
              message: "SERVER-WORDS",
              retry: "safe",
            },
          },
          { status: 503 },
        ),
      ),
  });
  const lease = createCloudLeaseClient({
    key: KEY,
    http,
    now: () => NOW,
    credentials: credentialStore(filesWith([entry(NOW)])),
  });
  const failed = await failureOf(() => lease.command(cmd, () => true));
  expect(exit(failed)).toBe(1);
  expect(failed.error).toEqual({
    code: "UNAVAILABLE",
    message: "The Forge cloud gave no usable answer.",
    retry: "safe",
  });
}, 30_000);

test("refused issue.create with 429 RATE_LIMITED is not reported as created", async () => {
  const http = createCloudHttp({
    commandPolicy: cloudCommandPolicy,
    origin: KEY.origin,
    project: KEY.project,
    fetch: () =>
      Promise.resolve(
        Response.json(
          {
            ok: false,
            status: "FAIL",
            warnings: [],
            error: {
              code: "RATE_LIMITED",
              message: "Command rate limit exceeded",
              retry: "safe",
            },
          },
          { status: 429, headers: { "Retry-After": "12" } },
        ),
      ),
  });
  const lease = createCloudLeaseClient({
    key: KEY,
    http,
    now: () => NOW,
    credentials: credentialStore(filesWith([entry(NOW)])),
  });
  const failed = await failureOf(() =>
    lease.command(
      {
        ...cmd,
        op: "issue.create",
        input: { title: "Rate limited" },
      },
      () => true,
    ),
  );
  expect(failed.error.code).toBe("RATE_LIMITED");
  expect(failed.error.retry).toBe("safe");
  expect(exit(failed)).toBe(1);
}, 30_000);

for (const [label, op, wantRetry] of [
  ["read", "issue.show", "safe"],
  ["write", "issue.create", "reconcile_first"],
  ["unknown operation", "future.unknown", "reconcile_first"],
  ["block invoke", "cloud.block-invoke", "reconcile_first"],
] as const) {
  const cases: readonly [string, CloudFetch, number?][] = [
    [
      "500 bare INTERNAL",
      () =>
        Promise.resolve(
          Response.json(
            { ok: false, error: { code: "INTERNAL" } },
            { status: 500 },
          ),
        ),
    ],
    [
      "503 UNAVAILABLE ignoring server retry",
      () =>
        Promise.resolve(
          Response.json(
            {
              ok: false,
              status: "FAIL",
              warnings: [],
              error: {
                code: "UNAVAILABLE",
                message: "SERVER-WORDS",
                retry: wantRetry === "safe" ? "never" : "safe",
              },
            },
            { status: 503 },
          ),
        ),
    ],
    ["timeout", () => new Promise<Response>(() => undefined), 20],
    [
      "lost connection",
      () => Promise.reject(new Error(`connection reset ${TOKEN}`)),
    ],
    ["unreadable answer", () => Promise.resolve(new Response("{not-json"))],
  ];
  for (const [fault, fetch, timeoutMs] of cases) {
    test(`unknown cloud outcome for ${label} (${fault}) returns retry ${wantRetry} without automatic retry`, async () => {
      let sent = 0;
      const http = createCloudHttp({
        commandPolicy: cloudCommandPolicy,
        origin: KEY.origin,
        project: KEY.project,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        fetch: (url, init) => {
          sent += 1;
          return fetch(url, init);
        },
      });
      const lease = createCloudLeaseClient({
        key: KEY,
        http,
        now: () => NOW,
        credentials: credentialStore(filesWith([entry(NOW)])),
      });
      const failed = await failureOf(() =>
        lease.command({ ...cmd, op }, () => true),
      );
      expect(sent).toBe(1);
      expect(exit(failed)).toBe(1);
      expect(failed.error.code).toBe("UNAVAILABLE");
      expect(failed.error.retry).toBe(wantRetry);
      if (fault === "500 bare INTERNAL")
        expect(failed.error.message).toBe(
          "The Forge cloud had an internal error.",
        );
      expect(JSON.stringify(failed.error)).not.toContain(TOKEN);
    }, 10_000);
  }
}

test("lease holder read and lease writes classify unknown outcomes independently", async () => {
  const http = createCloudHttp({
    commandPolicy: cloudCommandPolicy,
    origin: KEY.origin,
    project: KEY.project,
    fetch: () => Promise.reject(new Error("socket hang up")),
  });
  const lease = createCloudLeaseClient({
    key: KEY,
    http,
    now: () => NOW,
    credentials: credentialStore(filesWith([entry(NOW)])),
  });
  const holderFailed = await failureOf(() => lease.holder(SUBJECT));
  expect([holderFailed.error.code, holderFailed.error.retry]).toEqual([
    "UNAVAILABLE",
    "safe",
  ]);
  for (const call of [
    () => lease.claim(claim),
    () => lease.renew(renew),
    () => lease.release(rel),
  ]) {
    const failed = await failureOf(call);
    expect([failed.error.code, failed.error.retry]).toEqual([
      "UNAVAILABLE",
      "reconcile_first",
    ]);
  }
}, 10_000);

test("refusals, RATE_LIMITED, cancellation and before-send failures keep existing retry values", async () => {
  const refusedHttp = (code: string, status: number, serverRetry: string) =>
    createCloudHttp({
      commandPolicy: cloudCommandPolicy,
      origin: KEY.origin,
      project: KEY.project,
      fetch: () =>
        Promise.resolve(
          Response.json(
            {
              ok: false,
              status: "FAIL",
              warnings: [],
              error: { code, message: "SERVER-WORDS", retry: serverRetry },
            },
            { status },
          ),
        ),
    });
  const clientFor = (
    http: ReturnType<typeof createCloudHttp>,
    s?: AbortSignal,
  ) =>
    createCloudLeaseClient({
      key: KEY,
      http,
      now: () => NOW,
      credentials: credentialStore(filesWith([entry(NOW)])),
      ...(s === undefined ? {} : { signal: s }),
    });
  const refusalFailed = await failureOf(() =>
    clientFor(refusedHttp("INPUT_INVALID", 400, "safe")).command(
      cmd,
      () => true,
    ),
  );
  expect([refusalFailed.error.code, refusalFailed.error.retry]).toEqual([
    "INPUT_INVALID",
    "never",
  ]);
  const rateFailed = await failureOf(() =>
    clientFor(refusedHttp("RATE_LIMITED", 429, "never")).command(
      { ...cmd, op: "issue.create" },
      () => true,
    ),
  );
  expect([rateFailed.error.code, rateFailed.error.retry]).toEqual([
    "RATE_LIMITED",
    "safe",
  ]);
  const controller = new AbortController();
  controller.abort();
  const cancelledFailed = await failureOf(() =>
    clientFor(
      refusedHttp("UNAVAILABLE", 503, "safe"),
      controller.signal,
    ).command(cmd, () => true),
  );
  expect([cancelledFailed.error.code, cancelledFailed.error.retry]).toEqual([
    "INVOCATION_CANCELLED",
    "never",
  ]);
  const beforeSendFailed = await failureOf(() =>
    clientFor(refusedHttp("UNAVAILABLE", 503, "safe")).command(
      {
        ...cmd,
        context: {
          ...cmd.context,
          session: { id: "s1", device: "other-device" },
        },
      },
      () => true,
    ),
  );
  expect([beforeSendFailed.error.code, beforeSendFailed.error.retry]).toEqual([
    "AUTH_DEVICE_MISMATCH",
    "never",
  ]);
}, 10_000);

test("record client read classifies unknown outcome as safe and commit stays reconcile_first", async () => {
  const http = createCloudHttp({
    commandPolicy: cloudCommandPolicy,
    origin: KEY.origin,
    project: KEY.project,
    fetch: () => Promise.resolve(new Response("{bad")),
  });
  const records = createCloudRecordClient({
    key: KEY,
    http,
    now: () => NOW,
    credentials: credentialStore(filesWith([entry(NOW)])),
  });
  const readFailed = await failureOf(() => records.read(READ));
  expect([readFailed.error.code, readFailed.error.retry]).toEqual([
    "UNAVAILABLE",
    "safe",
  ]);
  const commitFailed = await failureOf(() => records.commit(COMMIT));
  expect([commitFailed.error.code, commitFailed.error.retry]).toEqual([
    "UNAVAILABLE",
    "reconcile_first",
  ]);
}, 10_000);

const epoch = "sha256:" + "a".repeat(64);
const capabilities = { epoch, now: NOW, expiresAt: NOW + 60000 };
const guard = { epoch, deadline: NOW + 1000 };
const edit = {
  ...cmd,
  op: "issue.comment" as const,
  input: { text: "private-input" },
};
const success = {
  ok: true,
  status: "OK",
  op: edit.op,
  result: { id: 1 },
  warnings: [],
};
function edits(
  fetch: (...args: Parameters<CloudFetch>) => Response | Promise<Response>,
  signal = new AbortController().signal,
) {
  const options = {
    key: KEY,
    credentials: credentialStore(filesWith([entry(NOW)])),
    now: () => NOW,
    signal,
    http: createCloudHttp({
      origin: ORIGIN,
      project: PROJECT,
      fetch: (...args) => Promise.resolve(fetch(...args)),
      commandPolicy: cloudCommandPolicy,
    }),
  };
  return {
    options,
    client: createStoredEditClient(options),
    ordinary: createCloudLeaseClient(options),
  };
}
const validEdit = (value: unknown) => JSON.stringify(value) === '{"id":1}';

test("stored edits probe requires an exact authenticated Home answer", async () => {
  const { client } = edits((url, init) => {
    expect(url).toBe(ORIGIN + "/p/" + PROJECT + "/capabilities");
    expect(init.method).toBe("GET");
    expect(init.headers.authorization).toBe("Bearer " + TOKEN);
    return Response.json({ ok: true, value: capabilities });
  });
  expect(await client.probe()).toEqual({
    kind: "supported",
    value: capabilities,
  });
  for (const response of [
    new Response("missing", { status: 404 }),
    Response.json([]),
    Response.json({ ok: true, value: { ...capabilities, other: 1 } }),
    Response.json({ ok: true, value: { ...capabilities, epoch: TOKEN } }),
    Response.json({ ok: true, value: { ...capabilities, now: 1.5 } }),
  ]) {
    expect(await edits(() => response).client.probe()).toEqual({
      kind: "unsupported",
    });
  }
});

test("guard and original id reach only the stored command", async () => {
  const bodies: unknown[] = [];
  const { client, ordinary } = edits((_, init) => {
    bodies.push(JSON.parse(init.body!));
    return Response.json(success);
  });
  expect(await client.send(edit, guard, validEdit)).toEqual({
    kind: "accepted",
    result: success.result,
  });
  await ordinary.command(edit, validEdit);
  const expected = { ...edit, context: wireCmd.context };
  expect(bodies).toEqual([{ ...expected, guard }, expected]);
});

test("guard reasons require a guarded conflict and older clients retain the conflict code", async () => {
  for (const reasonId of ["guard.epoch_changed", "guard.deadline_passed"]) {
    for (const [code, status] of [
      ["INPUT_CONFLICT", 409],
      ["INPUT_INVALID", 400],
    ] as const) {
      const http = (legacy: boolean) =>
        createCloudHttp({
          origin: ORIGIN,
          project: PROJECT,
          commandPolicy: legacy
            ? () => ({ retry: "reconcile_first", reason: () => undefined })
            : cloudCommandPolicy,
          fetch: () =>
            Promise.resolve(
              Response.json(
                { ok: false, error: { code, reasonId } },
                { status },
              ),
            ),
        });
      const plain = { kind: "refused", code } as const;
      expect(await http(true).command(TOKEN, { ...edit, guard })).toEqual(
        plain,
      );
      expect(await http(false).command(TOKEN, edit)).toEqual(plain);
      if (code === "INPUT_INVALID")
        expect(await http(false).command(TOKEN, { ...edit, guard })).toEqual(
          plain,
        );
    }
  }
});

test("stored commands classify refusals and discard private diagnostics", async () => {
  for (const [code, status, kind] of [
    ["INPUT_CONFLICT", 409, "refused"],
    ["AUTH_FORBIDDEN", 403, "refused"],
    ["AUTH_DEVICE_MISMATCH", 403, "refused"],
    ["AUTH_INVALID", 401, "sign_in_ended"],
    ["RATE_LIMITED", 429, "unknown"],
  ] as const) {
    const { client } = edits(() =>
      Response.json(
        { ok: false, error: { code, message: TOKEN + edit.input.text } },
        { status },
      ),
    );
    expect(await client.send(edit, guard, validEdit)).toEqual({ kind });
  }
});

test("a stored creation keeps the local reason for capacity refusals", async () => {
  for (const [code, reason] of [
    ["STORAGE_LIMIT_EXCEEDED", "Project storage limit exceeded"],
    [
      "QUOTA_EXHAUSTED",
      "Durable Object daily quota exhausted; retry after 00:00 UTC",
    ],
  ] as const) {
    const { client } = edits(() =>
      Response.json(
        { ok: false, error: { code, message: "private server text" } },
        { status: 503 },
      ),
    );
    expect(
      await client.send({ ...edit, op: "issue.create" }, guard, validEdit),
    ).toEqual({ kind: "refused", reason });
  }
});

test("only cancellation before dispatch proves no send", async () => {
  let sent = 0;
  const lost = () => {
    sent++;
    throw new Error(TOKEN + edit.input.text);
  };
  expect(
    await edits(lost, AbortSignal.abort()).client.send(edit, guard, validEdit),
  ).toEqual({ kind: "not_reached" });
  expect(sent).toBe(0);
  expect(await edits(lost).client.send(edit, guard, validEdit)).toEqual({
    kind: "unknown",
  });
  expect(sent).toBe(1);
  for (const result of [{ id: 2 }, { id: TOKEN }]) {
    expect(
      await edits(() => Response.json({ ...success, result })).client.send(
        edit,
        guard,
        () => result.id !== 2,
      ),
    ).toEqual({ kind: "unknown" });
  }
});
test("a stored command timeout after dispatch leaves acceptance unknown", async () => {
  let sent = false;
  const { client } = edits(() => {
    sent = true;
    return new Promise<Response>(() => {});
  }, AbortSignal.timeout(30));
  expect(await client.send(edit, guard, validEdit)).toEqual({
    kind: "unknown",
  });
  expect(sent).toBe(true);
});

test("a malformed stored guard cannot become an ordinary write", async () => {
  let sent = false;
  const { client } = edits(() => {
    sent = true;
    return Response.json(success);
  });
  expect(
    await client.send(edit, { ...guard, deadline: NaN }, validEdit),
  ).toEqual({ kind: "refused" });
  expect(sent).toBe(false);
});

for (const locked of [false, true])
  test(
    "saved sign-in with " + (locked ? "locked store" : "missing handle"),
    async () => {
      const other = referencedEntry();
      const { store } = memoryHandles();
      if (locked)
        store.get = () =>
          Promise.resolve({
            kind: "unavailable",
            reason: "locked",
            remedy: "unlock",
          });
      const credentials = credentialStore(
        filesWith([entry(NOW), { ...other.entry, identity: OTHER_PROJECT_ID }]),
        { handles: store },
      );
      const { options } = edits(() =>
        Response.json({ ok: true, value: capabilities }),
      );
      const box = queue(other.id, 1);
      const report = await drainCommands({
        ...options,
        credentials,
        box,
        validate: () => true,
        saved: (id) => saved(credentials, KEY, id, NOW),
      });
      expect(report).toMatchObject(
        locked
          ? { state: "unavailable", blocked: 0 }
          : { state: "complete", blocked: 1 },
      );
    },
    30000,
  );

function queue(tokenId: string, count: number): CommandOutbox {
  const rows: ReturnType<CommandOutbox["list"]> = Array.from(
    { length: count },
    (_, i) => ({
      ...KEY,
      ...holderOf("s1"),
      ...edit,
      tokenId,
      epoch,
      savedAt: NOW,
      state: "waiting",
      ref: `Q${i + 1}`,
    }),
  );
  return Object.assign({} as CommandOutbox, {
    list: () => rows,
    lock: () => Promise.resolve({ release() {} }),
    block(ref: string, reason: string) {
      const i = rows.findIndex((r) => r.ref === ref);
      rows[i] = { ...rows[i]!, state: "blocked", reason };
    },
  });
}

test("ended sign-in respects cancellation and resumes in batches", async () => {
  const { options } = edits(() =>
    Response.json(
      { ok: false, error: { code: "AUTH_REVOKED" } },
      { status: 401 },
    ),
  );
  const box = queue(entry(NOW).id, 28);
  const run = (signal?: AbortSignal) =>
    drainCommands({
      ...options,
      box,
      signal: signal ?? options.signal,
      validate: () => true,
    });
  const abort = new AbortController();
  const block = box.block.bind(box);
  box.block = (...args) => {
    block(...args);
    abort.abort();
  };
  expect(await run(abort.signal)).toMatchObject({
    state: "cancelled",
    blocked: 1,
  });
  box.block = block;
  expect(await run()).toMatchObject({ state: "limit", blocked: 25 });
  expect(await run()).toMatchObject({ state: "sign_in_ended", blocked: 2 });
}, 30000);

for (const fault of ["forbidden", "damaged"])
  test(
    "another sign-in sends past a " + fault + " saved sign-in",
    async () => {
      const other = referencedEntry();
      const { store } = memoryHandles();
      await store.set(
        cloudTokenHandle(other.id),
        fault === "damaged" ? "[" : other.token,
      );
      const credentials = credentialStore(
        filesWith([entry(NOW), { ...other.entry, identity: OTHER_PROJECT_ID }]),
        { handles: store },
      );
      const posted: string[] = [];
      const { options } = edits((_, init) => {
        if (init.method === "POST") {
          if (init.headers.authorization !== "Bearer " + TOKEN)
            throw new Error("wrong sign-in");
          posted.push(
            (JSON.parse(init.body!) as { requestId: string }).requestId,
          );
          return Response.json({
            ...success,
            result: { commentId: "comment" },
          });
        }
        return init.headers.authorization === "Bearer " + TOKEN
          ? Response.json({ ok: true, value: capabilities })
          : Response.json(
              { ok: false, error: { code: "AUTH_FORBIDDEN" } },
              { status: 403 },
            );
      });
      const box = queue(other.id, 4);
      const rows = box.list(KEY);
      for (const i of [1, 3])
        rows[i] = {
          ...rows[i]!,
          tokenId: entry(NOW).id,
          requestId: "request-" + i,
        };
      box.attempt = () => {};
      box.sent = (ref, permanentId) => {
        const i = rows.findIndex((row) => row.ref === ref);
        rows[i] = { ...rows[i]!, state: "sent", permanentId };
      };
      const run = () =>
        drainCommands({
          ...options,
          credentials,
          box,
          validate: () => true,
          saved: (id, signal) =>
            saved(credentials, KEY, id, NOW, options.http, signal),
        });
      expect((await run()).sent).toBe(2);
      expect((await run()).sent).toBe(0);
      expect(posted).toEqual(["request-1", "request-3"]);
      expect(rows.map((row) => row.state)).toEqual([
        "waiting",
        "sent",
        "waiting",
        "sent",
      ]);
    },
    15000,
  );

test("saved access never probes another Home or project", async () => {
  const credentials = credentialStore(filesWith([entry(NOW)]));
  let calls = 0;
  const { options } = edits(() => {
    calls++;
    throw new Error("unexpected probe");
  });
  for (const target of [{ origin: OTHER_ORIGIN }, { project: "elsewhere" }])
    expect(
      await saved(
        credentials,
        KEY,
        entry(NOW).id,
        NOW,
        { ...options.http, ...target },
        options.signal,
      ),
    ).toBe(true);
  expect(calls).toBe(0);
});

test("send probes a forbidden saved sign-in only when a later comment can proceed", async () => {
  const other = referencedEntry();
  const { store } = memoryHandles();
  await store.set(cloudTokenHandle(other.id), other.token);
  const files = filesWith([
    entry(NOW),
    { ...other.entry, identity: OTHER_PROJECT_ID },
  ]);
  const open = spyOn(profile, "openCloudFiles").mockReturnValue(files);
  const shipped = spyOn(capture, "captureShippedBlock").mockReturnValue({
    manifest: { operations: { "issue.comment": { input: {} } } },
    validate: () => false,
  } as unknown as ReturnType<typeof capture.captureShippedBlock>);
  try {
    for (const first of [true, false]) {
      const box = queue(other.id, 2);
      const rows = box.list(KEY);
      box.list = () => rows.slice();
      const i = first ? 1 : 0;
      rows[i] = { ...rows[i]!, tokenId: entry(NOW).id };
      let probes = 0;
      const report = await send(
        {
          root: process.cwd(),
          deviceRoot: ".",
          home: ".",
          env: {},
          now: () => NOW,
          handles: store,
          signal: new AbortController().signal,
          fetch: (_, init) => {
            if (init.headers.authorization === "Bearer " + TOKEN)
              return Promise.resolve(
                Response.json({ ok: true, value: capabilities }),
              );
            probes++;
            return Promise.resolve(
              Response.json(
                { ok: false, error: { code: "AUTH_FORBIDDEN" } },
                { status: 403 },
              ),
            );
          },
        },
        { ...KEY, schema: 1 },
        box,
      );
      expect(probes).toBe(first ? 1 : 0);
      expect(report.blocked).toBe(1);
      expect(rows[i]).toMatchObject({ reason: "invalid saved command" });
      expect(rows[1 - i]?.state).toBe("waiting");
    }
  } finally {
    open.mockRestore();
    shipped.mockRestore();
  }
});
