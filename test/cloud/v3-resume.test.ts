import { hosted } from "../../cloud/src/hosted-registration.ts";
import {
  storedControl,
  activationStop,
  replayResume,
} from "../../cloud/src/v3-control-record.ts";
import type { LaneControlGlobal } from "../../src/hosted/families.ts";
import {
  add,
  cap,
  empty,
  negate,
  remaining,
  TEST_TRANSCRIPT_PAGES,
  TEST_BUCKET_FILL_BYTES,
} from "./v3-capacity-boundary.fixture.ts";
import { publisher } from "../../cloud/src/v3-publisher.ts";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import type {
  DeviceBrowserOptions,
  DeviceUpstream,
} from "../../cloud/src/auth/device-browser.ts";
import { prepareReceipt } from "../../cloud/src/command-write.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { receiptScope } from "../../cloud/src/issue-request-id.ts";
import {
  type Frame,
  admits,
  MINIMUM_SNAPSHOT_BUCKETS,
  append,
  readV3GlobalControl,
  readV3Value,
  viewV3,
} from "../../cloud/src/v3-store.ts";
import {
  type ApprovalFields,
  approvalPayloadDigest,
  signApproval,
  signTicket,
  verifyApproval,
} from "../../cloud/src/v3-seal.ts";
import { canonicalJson, digestValue } from "../../src/core/config/pointer.ts";
import { testIdentityVerifier } from "../contract/lib/identity-verifier.ts";
import {
  fixture,
  guardFixture,
  portableOf,
  portableUpload,
  probe,
  recovered,
} from "./v3-project.fixture.ts";

setDefaultTimeout(30_000);

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const base = Date.parse("2026-11-20T12:00:00.000Z");
const HOUR = 3_600_000;
const LIFETIME = 600_000;
const origin = "https://fixture.example";
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const ownerEnv = {
  ...env,
  CLERK_ISSUER: "https://clerk.example",
  FORGE_OWNER_SUBJECT: "user_Owner1",
  CLERK_CLIENT_ID: "client",
  CLERK_REDIRECT_URI: `${origin}/callback`,
};
const tokenBody = { device: "laptop", session: "run-1", ttlMs: HOUR };
const otherTokenBody = { device: "phone", session: "run-2", ttlMs: HOUR };
const promoteCookie = "__Host-forge_promote";
const actor = { kind: "agent", id: "fixture" } as const;
const session = { id: "run-1" } as const;
const held = { actor, session, leaseGeneration: 1 };
const note = { operation: "fixture.note", time: 1, events: [] };

beforeEach(() => setSystemTime(base));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof fixture>;
type ApprovalRow = Record<string, unknown> & { id: string };
type Json = Record<string, unknown>;
type Reply = {
  readonly status: number;
  readonly body: {
    ok?: boolean;
    value?: unknown;
    error?: { code: string; message: string };
  };
};
type Portable = {
  readonly pages: { id: string; body: string }[];
  readonly head: number;
  readonly eventWatermark: number;
  readonly recordFloor: number;
  readonly publicDigest: string;
  readonly source: string;
};

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const browserValue = () => randomBytes(32).toString("base64url");
const cookiePair = (value: string) => `${promoteCookie}=${value}`;
const approvalRows = (f: Fixture) =>
  f.db
    .query<ApprovalRow, []>("SELECT * FROM cloud_v3_approvals ORDER BY id")
    .all();
const commitRows = (f: Fixture) =>
  f.db
    .query<{ sequence: number; body: string }, []>(
      "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence",
    )
    .all();
const frameOf = (row: { body: string }) => JSON.parse(row.body) as Json;
const rootBody = (f: Fixture) =>
  f.db
    .query<{ body: string }, []>("SELECT body FROM cloud_v3_root WHERE id=1")
    .get()!.body;
const rootOf = (f: Fixture) => JSON.parse(rootBody(f)) as Json;
const outcomeOf = (f: Fixture, id: string) => {
  const db = writableStore(f.storage);
  return readV3Value(db, recovered(db, f.seal()), "outcome", id);
};

const fieldsOf = (row: ApprovalRow): ApprovalFields => ({
  id: row.id,
  project: row.project as string,
  incarnation: row.incarnation as string,
  restoreEpoch: row.restore_epoch as string,
  activationDigest: row.activation_digest as string,
  operation: row.operation as ApprovalFields["operation"],
  operationDigest: row.operation_digest as string,
  tokenId: row.token_id as string,
  device: row.device as string,
  session: row.session as string,
  controlEpoch: row.control_epoch as number,
  policyIdentity: row.policy_identity as string,
  status: row.status as ApprovalFields["status"],
  requestedAt: row.requested_at as number,
  expiresAt: row.expires_at as number,
  decidedAt: row.decided_at as number | null,
  deciderIssuer: row.decider_issuer as string | null,
  deciderSubject: row.decider_subject as string | null,
  spentAt: row.spent_at as number | null,
});

const replaceApproval = (f: Fixture, row: ApprovalRow, patch: object) => {
  const next = { ...fieldsOf(row), ...patch };
  const stored = { ...next, mac: signApproval(f.seal(), next) };
  f.db.run(
    "UPDATE cloud_v3_approvals SET project=?, incarnation=?, restore_epoch=?, activation_digest=?, operation=?, operation_digest=?, token_id=?, device=?, session=?, control_epoch=?, policy_identity=?, status=?, requested_at=?, expires_at=?, decided_at=?, decider_issuer=?, decider_subject=?, spent_at=?, mac=? WHERE id=?",
    [
      stored.project,
      stored.incarnation,
      stored.restoreEpoch,
      stored.activationDigest,
      stored.operation,
      stored.operationDigest,
      stored.tokenId,
      stored.device,
      stored.session,
      stored.controlEpoch,
      stored.policyIdentity,
      stored.status,
      stored.requestedAt,
      stored.expiresAt,
      stored.decidedAt,
      stored.deciderIssuer,
      stored.deciderSubject,
      stored.spentAt,
      stored.mac,
      row.id,
    ] as never,
  );
  return stored;
};

interface Ports {
  readonly begins: [string, string][];
  readonly verifies: string[];
  readonly upstream: DeviceUpstream;
  readonly redemption: NonNullable<DeviceBrowserOptions["redemption"]>;
}

function ports(): Ports {
  const begins: [string, string][] = [];
  const verifies: string[] = [];
  const claimsOf = () => ({
    issuer: "https://clerk.example",
    subject: "user_Owner1",
    audience: "client",
    expiresAt: base + HOUR,
    authenticatedAt: base - 1_000,
  });
  const upstream: DeviceUpstream = {
    begin: (state, verifier) => {
      begins.push([state, verifier]);
      return Promise.resolve("https://provider.example/authorize");
    },
    verify: async (request, now, verifier) => {
      verifies.push(request.url);
      void verifier;
      const proof = new URL(request.url).searchParams.get("proof") ?? "";
      const result = await testIdentityVerifier(
        new Map([[proof, claimsOf()]]),
      ).verify(proof, "client", now);
      return {
        ...result,
        ...(result.ok ? { verifiedAudience: result.identity.audience } : {}),
      };
    },
  };
  const redemption = {
    claimOnce: () => Promise.resolve(true),
  };
  return { begins, verifies, upstream, redemption };
}

const clientOf = (f: Fixture, browser: Ports) =>
  new Project(f.context, f.env, {
    upstream: browser.upstream,
    redemption: browser.redemption,
  });

async function issued(f: Fixture, body = tokenBody) {
  const reply = await f.send("devices", body);
  expect(reply.status).toBe(200);
  return (
    reply.body as {
      value: { id: string; token: string; expiresAt: number };
    }
  ).value;
}

async function requestedApproval(f: Fixture, token: string) {
  const reply = await f.send(
    "promotion",
    {},
    { authorization: `Bearer ${token}` },
  );
  expect(reply.status).toBe(200);
  const value = (
    reply.body as {
      value: { approval: string; expiresAt: number; url: string };
    }
  ).value;
  expect(value.url).toBe(`/promote-approval?id=${value.approval}`);
  const rows = approvalRows(f).filter(({ id }) => id === value.approval);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function decideApproval(
  client: Project,
  f: Fixture,
  approval: ApprovalRow,
  browser: Ports,
  action: "approve" | "deny",
) {
  const cookie = browserValue();
  const ticket = signTicket(f.seal(), {
    action,
    approvalId: approval.id,
    cookieHash: sha(cookie),
    expiresAt: approval.expires_at as number,
    issuedAt: Date.now(),
    nonce: browserValue(),
    payloadDigest: approvalPayloadDigest(f.seal(), fieldsOf(approval)),
    project: approval.project as string,
  });
  const form = new URLSearchParams({
    ticket,
    csrf: cookie,
    ...(action === "approve" ? { confirm: "yes" } : {}),
  });
  const response = await client.fetch(
    new Request(`${origin}/promote-approval/${action}`, {
      method: "POST",
      headers: { Origin: origin, Cookie: cookiePair(cookie) },
      body: form,
    }),
  );
  expect(response.status).toBe(302);
  const jar = (response.headers.get("Set-Cookie") ?? "").split(";")[0]!;
  const state = browser.begins.at(-1)![0];
  const callback = await client.fetch(
    new Request(
      `${origin}/callback?${new URLSearchParams({ state, proof: "owner" })}`,
      { headers: { Cookie: jar } },
    ),
  );
  expect(callback.status).toBe(200);
  const row = approvalRows(f).find(({ id }) => id === approval.id)!;
  expect(row.status).toBe(action === "approve" ? "approved" : "denied");
  return row;
}

async function activated(f: Fixture) {
  const source = guardFixture(env);
  expect((await source.send(probe, {})).status).toBe(200);
  expect(
    (await source.send(`${probe}/commits`, { frames: [note] })).status,
  ).toBe(200);
  expect((await source.send(`${probe}/checkpoint`, {})).status).toBe(200);
  const portable = portableOf(source);
  const pages = portable.pages.map((page) =>
    page.id === "transcript:0"
      ? { ...page, body: canonicalJson([{ sequence: 1 }]) }
      : page,
  );
  const upload = portableUpload(f, { ...portable, pages });
  for (const page of [0, 1, 2]) expect((await upload(page)).status).toBe(200);
  source.db.close();
}

const promoteRequest = (token: string, approval: string) =>
  new Request(`${origin}/p/a/promote`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ approval }),
  });
const resumeRequest = (token: string, approval: string) =>
  new Request(`${origin}/p/a/resume`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ approval }),
  });

async function promote(
  f: Fixture,
  token: string,
  approval: string,
): Promise<Reply> {
  const response = await f.fetch(promoteRequest(token, approval));
  return {
    status: response.status,
    body: (await response.json()) as Reply["body"],
  };
}

async function resume(
  f: Fixture,
  token: string,
  approval: string,
): Promise<Reply> {
  const response = await f.fetch(resumeRequest(token, approval));
  return {
    status: response.status,
    body: (await response.json()) as Reply["body"],
  };
}

async function expectRefusal(
  f: ReturnType<typeof guardFixture>,
  send: () => Promise<Reply>,
  status: number,
  code: string,
) {
  const approvals = approvalRows(f);
  const commits = commitRows(f);
  const root = rootBody(f);
  const effects = f.observeEffects();
  const reply = await send();
  expect(reply.status).toBe(status);
  expect(reply.body.error).toMatchObject({ code });
  expect(approvalRows(f)).toEqual(approvals);
  expect(commitRows(f)).toEqual(commits);
  expect(rootBody(f)).toBe(root);
  expect(effects()).toMatchObject({
    sqlWriteAttempts: 0,
    sqlAndKvIntact: true,
  });
}

async function awaiting() {
  const f = guardFixture(ownerEnv);
  await activated(f);
  const browser = ports();
  const client = clientOf(f, browser);
  const token = await issued(f);
  const approval = await requestedApproval(f, token.token);
  return { f, browser, client, token, approval };
}

async function promoted() {
  const ready = await awaiting();
  const row = await decideApproval(
    ready.client,
    ready.f,
    ready.approval,
    ready.browser,
    "approve",
  );
  const reply = await promote(ready.f, ready.token.token, row.id);
  expect(reply.status).toBe(200);
  return { ...ready, approval: row };
}

async function resumable() {
  const done = await promoted();
  const approval = await requestedApproval(done.f, done.token.token);
  expect(approval.operation).toBe("lane.resume");
  expect(approval.control_epoch).toBe(1);
  return { ...done, approval };
}

async function resumed() {
  const ready = await resumable();
  const browser = ports();
  const row = await decideApproval(
    clientOf(ready.f, browser),
    ready.f,
    ready.approval,
    browser,
    "approve",
  );
  return { ...ready, approval: row };
}

const command = (f: Fixture, token: string, body: object) =>
  f.send("command", body, { authorization: `Bearer ${token}` });

const settleCheckpoint = async (f: Fixture) => {
  for (let i = 0; i < 8; i++) {
    const step = await f.send(`${probe}/checkpoint`, {});
    expect(step.status).toBe(200);
    if (!(step.body as { value: { more: boolean } }).value.more) break;
  }
};

const exportPortable = async (f: Fixture): Promise<Portable> => {
  const reply = await f.fetch(
    new Request(`${origin}/p/a/export`, { method: "POST" }),
  );
  expect(reply.status).toBe(200);
  const value = (
    (await reply.json()) as {
      value: { manifest: Json; pages: { id: string; body: string }[] };
    }
  ).value;
  return {
    pages: value.pages,
    head: value.manifest.head as number,
    eventWatermark: value.manifest.eventWatermark as number,
    recordFloor: value.manifest.recordFloor as number,
    publicDigest: value.manifest.publicDigest as string,
    source: value.manifest.source as string,
  };
};

test("an approved resume writes the pinned frame outcome and clears the stop", async () => {
  const { f, token, approval } = await resumed();
  using _db = f.db;
  const before = rootOf(f);
  const cold = recovered(writableStore(f.storage), f.seal());
  const stoppedControl = readV3GlobalControl(writableStore(f.storage), cold);
  const controlDigest = digestValue(stoppedControl);
  const reply = await resume(f, token.token, approval.id);
  expect(reply.status).toBe(200);
  const activation = commitRows(f)[0]!;
  const sequence = activation.sequence + 2;
  const result = { state: "resumed", stopped: false, sequence };
  expect(reply.body).toEqual({ ok: true, value: result });

  const rows = commitRows(f);
  expect(rows).toHaveLength(3);
  const resumeRow = rows[2]!;
  expect(resumeRow.sequence).toBe(sequence);
  const body = resumeRow.body;
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(4096);
  const frame = frameOf(resumeRow);
  expect(canonicalJson(frame)).toBe(body);
  expect(Object.keys(frame).sort().join()).toBe(
    "approval,controlEpoch,events,format,operation,outcome,sequence,time",
  );
  expect(frame.format).toBe("forge-cloud-commit/3");
  expect(frame.operation).toBe("lane.resume");
  expect(frame.sequence).toBe(sequence);
  expect(frame.time).toBe(base);
  expect(frame.controlEpoch).toBe(stoppedControl.epoch);
  expect(frame.events).toEqual([
    {
      type: "lane.resume",
      actor: "owner",
      at: new Date(base).toISOString(),
    },
  ]);

  const row = approvalRows(f).find(({ id }) => id === approval.id)!;
  expect(row.status).toBe("spent");
  expect(row.spent_at).toBe(base);
  expect(verifyApproval(f.seal(), fieldsOf(row), row.mac as string)).toBe(true);
  const approver = digestValue([
    ownerEnv.CLERK_ISSUER,
    ownerEnv.FORGE_OWNER_SUBJECT,
  ]);
  expect(frame.approval).toEqual({
    id: approval.id,
    operationDigest: digestValue(["lane.resume", controlDigest]),
    approver,
    approvedAt: row.decided_at,
    expiresAt: row.expires_at,
  });

  const principal = ["token", token.id, "laptop"] as const;
  const receipt = prepareReceipt(
    "command",
    principal,
    "resume",
    frame.approval,
  );
  expect(frame.outcome).toEqual({
    id: receipt.requestId,
    fingerprint: receipt.fingerprint,
    scope: { family: "command", ...receiptScope(principal) },
    status: "ok",
    result,
    retryUntil: base + HOUR,
  });

  const after = rootOf(f);
  expect(after).toEqual(before);
  expect(after.generation).toBe(2);

  const resumedControl = readV3GlobalControl(
    writableStore(f.storage),
    recovered(writableStore(f.storage), f.seal()),
  );
  expect(resumedControl.epoch).toBe(stoppedControl.epoch + 1);
  expect(resumedControl.stopAll).toBeNull();
  expect(resumedControl.resumeAllEpoch).toBe(stoppedControl.epoch + 1);
  expect(resumedControl.incarnation).toBe(stoppedControl.incarnation);

  const view = await f.send(probe);
  expect(view.status).toBe(200);
  f.restart();
  const coldAfter = recovered(writableStore(f.storage), f.seal());
  expect(view.body).toEqual({ ok: true, value: viewV3(coldAfter) });
  expect(coldAfter.head).toBe(sequence);
  expect(coldAfter.eventWatermark).toBe(cold.eventWatermark + 1);
  expect(outcomeOf(f, receipt.requestId) as unknown).toEqual({
    outcome: frame.outcome,
    time: base,
  });
});

test("resume clears the stop after the promoted project is checkpointed", async () => {
  const done = await promoted();
  const { f, token } = done;
  using _db = f.db;
  await settleCheckpoint(f);
  const approval = await requestedApproval(f, token.token);
  expect(approval.operation).toBe("lane.resume");
  const browser = ports();
  const row = await decideApproval(
    clientOf(f, browser),
    f,
    approval,
    browser,
    "approve",
  );
  const reply = await resume(f, token.token, row.id);
  expect(reply.status).toBe(200);
  expect(reply.body).toEqual({
    ok: true,
    value: {
      state: "resumed",
      stopped: false,
      sequence: commitRows(f).at(-1)!.sequence,
    },
  });

  const status = await f.send("status");
  expect(status.status).toBe(200);
  expect(status.body).toMatchObject({
    ok: true,
    value: { initialized: true, stopped: false },
  });

  const cold = recovered(writableStore(f.storage), f.seal());
  const control = readV3GlobalControl(writableStore(f.storage), cold);
  expect(control.stopAll).toBeNull();
  expect(control.epoch).toBe(2);
  const view = await f.send(probe);
  expect(view.status).toBe(200);
  expect(view.body).toEqual({ ok: true, value: viewV3(cold) });
  f.restart();
  const coldAfter = recovered(writableStore(f.storage), f.seal());
  expect(viewV3(coldAfter)).toEqual(viewV3(cold));
});

test("resume refuses a pending approval a stale epoch or another session", async () => {
  const pending = await resumable();
  using _pending = pending.f.db;
  await expectRefusal(
    pending.f,
    () => resume(pending.f, pending.token.token, pending.approval.id),
    409,
    "APPROVAL_REQUIRED",
  );

  const stale = await resumed();
  using _stale = stale.f.db;
  replaceApproval(stale.f, stale.approval, { controlEpoch: 2 });
  await expectRefusal(
    stale.f,
    () => resume(stale.f, stale.token.token, stale.approval.id),
    409,
    "INPUT_CONFLICT",
  );

  const otherSession = await resumed();
  using _otherSession = otherSession.f.db;
  const other = await issued(otherSession.f, otherTokenBody);
  await expectRefusal(
    otherSession.f,
    () => resume(otherSession.f, other.token, otherSession.approval.id),
    409,
    "INPUT_CONFLICT",
  );
});

test("resume refuses a still approved promote approval of the wrong operation", async () => {
  const ready = await awaiting();
  const { f, token } = ready;
  using _db = f.db;
  const second = await requestedApproval(f, token.token);
  const firstBrowser = ports();
  const first = await decideApproval(
    clientOf(f, firstBrowser),
    f,
    ready.approval,
    firstBrowser,
    "approve",
  );
  const secondBrowser = ports();
  const other = await decideApproval(
    clientOf(f, secondBrowser),
    f,
    second,
    secondBrowser,
    "approve",
  );
  expect((await promote(f, token.token, first.id)).status).toBe(200);
  await expectRefusal(
    f,
    () => resume(f, token.token, other.id),
    409,
    "INPUT_CONFLICT",
  );
});

test("resume refuses an approved resume approval relabelled to the promote operation", async () => {
  const ready = await resumable();
  const { f, token } = ready;
  using _db = f.db;
  const browser = ports();
  const row = await decideApproval(
    clientOf(f, browser),
    f,
    ready.approval,
    browser,
    "approve",
  );
  replaceApproval(f, row, {
    operation: "restore.promote",
    operationDigest: digestValue([
      "restore.promote",
      row.activation_digest as string,
    ]),
  });
  await expectRefusal(
    f,
    () => resume(f, token.token, row.id),
    409,
    "INPUT_CONFLICT",
  );
});

test("an exact resume retry replays the stored outcome and a different approval conflicts", async () => {
  const ready = await resumed();
  const { f, token } = ready;
  using _db = f.db;
  const second = await requestedApproval(f, token.token);
  const browser = ports();
  await decideApproval(clientOf(f, browser), f, second, browser, "approve");
  const first = await resume(f, token.token, ready.approval.id);
  expect(first.status).toBe(200);

  const effects = f.observeEffects();
  const retry = await resume(f, token.token, ready.approval.id);
  expect(retry.status).toBe(200);
  expect(retry.body).toEqual(first.body);
  expect(effects()).toMatchObject({
    sqlWriteAttempts: 0,
    sqlAndKvIntact: true,
  });

  await expectRefusal(
    f,
    () => resume(f, token.token, second.id),
    409,
    "INPUT_CONFLICT",
  );
});

test("a resumed project closes claims renews releases checkpoints exports and restores again", async () => {
  const { f, token, approval } = await resumed();
  using _db = f.db;
  expect((await resume(f, token.token, approval.id)).status).toBe(200);
  const run = (body: object) => command(f, token.token, body);
  const createdReply = await run({
    op: "issue.create",
    requestId: "create",
    input: { title: "Resumed" },
    context: { actor },
  });
  expect(createdReply.status).toBe(200);
  const claimReply = await run({
    op: "issue.claim",
    requestId: "claim",
    input: { id: "forge-1", ttlSeconds: 60 },
    context: { actor, session },
  });
  expect(claimReply.status).toBe(200);
  expect(
    (
      await run({
        op: "issue.renew",
        requestId: "renew",
        input: { id: "forge-1", ttlSeconds: 60 },
        context: held,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await run({
        op: "issue.close",
        requestId: "close",
        input: { id: "forge-1", withoutReceipt: "manual close" },
        context: held,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await run({
        op: "issue.release",
        requestId: "release",
        input: { id: "forge-1" },
        context: held,
      })
    ).status,
  ).toBe(200);

  const status = await f.send("status");
  expect(status.status).toBe(200);
  expect(status.body).toMatchObject({
    ok: true,
    value: { initialized: true, stopped: false },
  });

  await settleCheckpoint(f);
  const firstExport = await exportPortable(f);

  const second = guardFixture(ownerEnv);
  using _second = second.db;
  const upload = portableUpload(second, firstExport);
  for (const page of [0, 1, 2]) expect((await upload(page)).status).toBe(200);
  expect(rootOf(second).generation).toBe(1);

  const cycleToken = await issued(second);
  const cycleBrowser = ports();
  const cycleClient = clientOf(second, cycleBrowser);
  const cycleApproval = await requestedApproval(second, cycleToken.token);
  const cycleApproved = await decideApproval(
    cycleClient,
    second,
    cycleApproval,
    cycleBrowser,
    "approve",
  );
  expect(
    (await promote(second, cycleToken.token, cycleApproved.id)).status,
  ).toBe(200);
  const cycleResume = await requestedApproval(second, cycleToken.token);
  expect(cycleResume.operation).toBe("lane.resume");
  const cycleResumed = await decideApproval(
    cycleClient,
    second,
    cycleResume,
    cycleBrowser,
    "approve",
  );
  expect((await resume(second, cycleToken.token, cycleResumed.id)).status).toBe(
    200,
  );

  await settleCheckpoint(second);
  const secondExport = await exportPortable(second);

  const third = guardFixture(ownerEnv);
  using _third = third.db;
  const secondUpload = portableUpload(third, secondExport);
  for (const page of [0, 1, 2])
    expect((await secondUpload(page)).status).toBe(200);
  const thirdCold = recovered(writableStore(third.storage), third.seal());
  const thirdView = viewV3(thirdCold);
  expect(thirdView.image.head).toBe(secondExport.head + 1);
  const probeView = await third.send(probe);
  expect(probeView.status).toBe(200);
  expect(probeView.body).toEqual({ ok: true, value: thirdView });
  const transcript = JSON.parse(secondExport.pages[2]!.body) as Json[];
  const resumeFrame = transcript
    .filter((frame) => frame.operation === "lane.resume")
    .at(-1)!;
  const folded = outcomeOf(third, (resumeFrame.outcome as { id: string }).id);
  expect(folded).toBeDefined();
});

test("legacy promote approvals still read and decide after the approvals migration", async () => {
  const f = guardFixture(ownerEnv);
  using _db = f.db;
  await activated(f);
  const token = await issued(f);
  await requestedApproval(f, token.token);
  const legacySchema =
    "CREATE TABLE cloud_v3_approvals (id TEXT PRIMARY KEY, project TEXT NOT NULL, incarnation TEXT NOT NULL, restore_epoch TEXT NOT NULL, activation_digest TEXT NOT NULL, operation TEXT NOT NULL, operation_digest TEXT NOT NULL, token_id TEXT NOT NULL, device TEXT NOT NULL, session TEXT NOT NULL, control_epoch INTEGER NOT NULL, policy_identity TEXT NOT NULL, status TEXT NOT NULL, requested_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, decider_issuer TEXT, decider_subject TEXT, spent_at INTEGER, mac TEXT NOT NULL) WITHOUT ROWID";
  f.db.exec("DROP TABLE cloud_v3_approvals");
  f.db.exec(legacySchema);
  const root = rootOf(f);
  const row = {
    id: crypto.randomUUID(),
    project: "a",
    incarnation: root.incarnation as string,
    restore_epoch: root.restoreEpoch as string,
    activation_digest: root.activationDigest as string,
    operation: "restore.promote",
    operation_digest: digestValue(["restore.promote", root.activationDigest]),
    token_id: token.id,
    device: "laptop",
    session: "run-1",
    control_epoch: 1,
    policy_identity: digestValue([
      ownerEnv.CLERK_ISSUER,
      ownerEnv.FORGE_OWNER_SUBJECT,
      ownerEnv.CLERK_CLIENT_ID,
    ]),
    status: "pending",
    requested_at: base,
    expires_at: base + LIFETIME,
    decided_at: null,
    decider_issuer: null,
    decider_subject: null,
    spent_at: null,
  };
  const key = Buffer.from(f.env.V3_SEAL_KEY as string, "base64url");
  const signed = canonicalJson([
    "forge/v3/approval/1",
    f.context.id!.toString(),
    row.id,
    row.project,
    row.incarnation,
    row.restore_epoch,
    row.activation_digest,
    row.operation,
    row.operation_digest,
    row.token_id,
    row.device,
    row.session,
    row.control_epoch,
    row.policy_identity,
    row.status,
    row.requested_at,
    row.expires_at,
    row.decided_at,
    row.decider_issuer,
    row.decider_subject,
    row.spent_at,
  ]);
  const mac = `${createHash("sha256").update(key).digest("hex").slice(0, 16)}.${createHmac(
    "sha256",
    key,
  )
    .update(signed)
    .digest("hex")}`;
  f.db.run(
    `INSERT INTO cloud_v3_approvals (${Object.keys(row).join(", ")}, mac) VALUES (${Object.keys(
      row,
    )
      .map(() => "?")
      .join(", ")}, ?)`,
    [...Object.values(row), mac] as never,
  );
  const legacy = approvalRows(f)[0]!;

  const next = await requestedApproval(f, token.token);
  expect(next.operation).toBe("restore.promote");

  const browser = ports();
  const client = clientOf(f, browser);
  const decided = await decideApproval(client, f, legacy, browser, "approve");
  expect(decided.status).toBe("approved");
  const reply = await promote(f, token.token, decided.id);
  expect(reply.status).toBe(200);
  expect(rootOf(f).generation).toBe(2);
  expect(approvalRows(f).find(({ id }) => id === decided.id)!.status).toBe(
    "spent",
  );
});

test("the worker gates the promote and resume routes on the admitted project", async () => {
  const f = guardFixture(ownerEnv);
  using _db = f.db;
  await activated(f);
  const browser = ports();
  const client = clientOf(f, browser);
  const token = await issued(f);
  const bindings = {
    ...ownerEnv,
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: (request: Request) => client.fetch(request) }),
    },
  };
  const call = async (request: Request) => {
    const response = await createWorker().fetch(request, bindings);
    return { status: response.status, body: await response.json() };
  };
  const other = await call(
    new Request(`${origin}/p/b/resume`, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}` },
      body: "{}",
    }),
  );
  expect(other.status).toBe(403);
  expect((other.body as { error: { code: string } }).error.code).toBe(
    "AUTH_FORBIDDEN",
  );
  const otherPromote = await call(
    new Request(`${origin}/p/b/promote`, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}` },
      body: "{}",
    }),
  );
  expect(otherPromote.status).toBe(403);
  expect((otherPromote.body as { error: { code: string } }).error.code).toBe(
    "AUTH_FORBIDDEN",
  );
  const forwarded = await call(
    new Request(`${origin}/p/a/resume`, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}` },
      body: "{}",
    }),
  );
  expect(forwarded.status).toBe(400);
  expect((forwarded.body as { error: { code: string } }).error.code).toBe(
    "INPUT_INVALID",
  );
});

test("promote and resume refuse a deselected project with an approved approval", async () => {
  const ready = await resumable();
  const { f, token, approval } = ready;
  using _db = f.db;
  const browser = ports();
  const approved = await decideApproval(
    clientOf(f, browser),
    f,
    approval,
    browser,
    "approve",
  );
  f.restart(false);
  await expectRefusal(
    f,
    () => promote(f, token.token, approved.id),
    404,
    "UNKNOWN_COMMAND",
  );
  await expectRefusal(
    f,
    () => resume(f, token.token, approved.id),
    404,
    "UNKNOWN_COMMAND",
  );
});

test("the resume approval preview names resume and not promotion", async () => {
  const ready = await resumable();
  const { f, approval } = ready;
  using _db = f.db;
  const cookie = browserValue();
  const client = clientOf(f, ports());
  const response = await client.fetch(
    new Request(`${origin}/promote-approval`, {
      method: "POST",
      headers: { Origin: origin, Cookie: cookiePair(cookie) },
      body: new URLSearchParams({ id: approval.id, csrf: cookie }),
    }),
  );
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain("<h1>Resume approval</h1>");
  expect(html).toContain("Confirm resume");
  expect(html).not.toContain("Promotion approval");
  expect(html).not.toContain("Confirm promotion");
});

test("resume works on a project served without testV3", async () => {
  const { f, token } = await resumable();
  using _db = f.db;
  const production = new Project({ ...f.context, testV3: false }, f.env);
  const request = await production.fetch(
    new Request(`${origin}/p/a/promotion`, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}` },
      body: "{}",
    }),
  );
  expect(request.status).toBe(200);
  const value = ((await request.json()) as { value: { approval: string } })
    .value;
  const cycleApproval = approvalRows(f).find(
    ({ id }) => id === value.approval,
  )!;
  const browser = ports();
  const decided = await decideApproval(
    clientOf(f, browser),
    f,
    cycleApproval,
    browser,
    "approve",
  );
  const response = await production.fetch(
    resumeRequest(token.token, decided.id),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    ok: true,
    value: {
      state: "resumed",
      stopped: false,
      sequence: commitRows(f).at(-1)!.sequence,
    },
  });
});

test("a restore leaves an expired unreleased lease unchanged so its old holder is refused and a fresh claim succeeds", async () => {
  const { f, token, approval } = await resumed();
  using _db = f.db;
  expect((await resume(f, token.token, approval.id)).status).toBe(200);
  const run = (body: object) => command(f, token.token, body);
  expect(
    (
      await run({
        op: "issue.create",
        requestId: "create",
        input: { title: "Expiring" },
        context: { actor },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await run({
        op: "issue.claim",
        requestId: "claim",
        input: { id: "forge-1", ttlSeconds: 1 },
        context: { actor, session },
      })
    ).status,
  ).toBe(200);
  setSystemTime(base + 2_000);
  await settleCheckpoint(f);
  const source = await exportPortable(f);

  const second = guardFixture(ownerEnv);
  using _second = second.db;
  const upload = portableUpload(second, source);
  for (const page of [0, 1, 2]) expect((await upload(page)).status).toBe(200);
  const leaseOf = () => {
    const db = writableStore(second.storage);
    return readV3Value(
      db,
      recovered(db, second.seal()),
      "lease",
      "issue:work-1",
    );
  };
  expect(leaseOf()).toMatchObject({
    generation: 1,
    expiresAt: new Date(base + 1_000).toISOString(),
  });
  expect(leaseOf()?.releasedAt).toBeUndefined();
  const restoredLease = leaseOf();

  const cycleToken = await issued(second);
  const cycleBrowser = ports();
  const cycleClient = clientOf(second, cycleBrowser);
  const promoteApproval = await decideApproval(
    cycleClient,
    second,
    await requestedApproval(second, cycleToken.token),
    cycleBrowser,
    "approve",
  );
  expect(
    (await promote(second, cycleToken.token, promoteApproval.id)).status,
  ).toBe(200);
  const resumeApproval = await decideApproval(
    cycleClient,
    second,
    await requestedApproval(second, cycleToken.token),
    cycleBrowser,
    "approve",
  );
  expect(
    (await resume(second, cycleToken.token, resumeApproval.id)).status,
  ).toBe(200);
  expect(leaseOf()).toEqual(restoredLease);

  const staleRenew = (requestId: string) =>
    command(second, cycleToken.token, {
      op: "issue.renew",
      requestId,
      input: { id: "forge-1", ttlSeconds: 60 },
      context: held,
    });
  const expired = await staleRenew("old-holder-renew");
  expect(expired.status).toBe(409);
  expect(expired.body).toMatchObject({
    ok: false,
    error: { code: "LEASE_EXPIRED" },
  });

  const freshToken = await issued(second, otherTokenBody);
  const claimed = await command(second, freshToken.token, {
    op: "issue.claim",
    requestId: "fresh-claim",
    input: { id: "forge-1", ttlSeconds: 60 },
    context: { actor, session: { id: "run-2" } },
  });
  expect(claimed.status).toBe(200);
  expect(leaseOf()).toMatchObject({ generation: 2 });
  expect(leaseOf()?.releasedAt).toBeUndefined();

  const stale = await staleRenew("old-holder-renew-again");
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({
    ok: false,
    error: { code: "LEASE_STALE" },
  });
});

test("inventory stays readable across promotion and resume", async () => {
  const { f, token, approval } = await resumed();
  using _db = f.db;
  const grant = publisher(
    writableStore(f.storage),
    f.seal(),
    "a",
    "owner",
    { action: "create", source: "store-a", ttlMs: 60000 },
    Date.now(),
  );
  if (!grant || !("token" in grant)) throw new Error("Missing publisher");
  const read = () =>
    f.send("inventory", undefined, {
      authorization: "Bearer " + grant.token,
      "X-Forge-Publisher-Source": "store-a",
    });
  expect(await read()).toMatchObject({
    status: 200,
    body: { value: { items: [] } },
  });
  expect((await resume(f, token.token, approval.id)).status).toBe(200);
  expect(await read()).toMatchObject({
    status: 200,
    body: { value: { items: [] } },
  });
});

for (const reason of ["FORBIDDEN", "REVOKED", "EXPIRED"]) {
  test(`resume refuses AUTH_${reason} before spending approval`, async () => {
    const { f, token, approval } = await resumed();
    using _db = f.db;
    if (reason === "REVOKED")
      expect((await f.send("revoke", { id: token.id })).status).toBe(200);
    if (reason === "EXPIRED") setSystemTime(token.expiresAt);
    await expectRefusal(
      f,
      async () => {
        const request = resumeRequest(token.token, approval.id);
        if (reason === "FORBIDDEN")
          request.headers.set("X-Forge-Owner", "laptop");
        const response = await f.fetch(request);
        return {
          status: response.status,
          body: (await response.json()) as Reply["body"],
        };
      },
      reason === "FORBIDDEN" ? 403 : 401,
      `AUTH_${reason}`,
    );
  });
}

test("resume conflicts without writes when approval predates the stop", async () => {
  const { f, token, approval } = await resumed();
  using _db = f.db;
  replaceApproval(f, approval, {
    requestedAt: base - 2,
    decidedAt: base - 1,
    expiresAt: base - 2 + LIFETIME,
  });
  await expectRefusal(
    f,
    () => resume(f, token.token, approval.id),
    409,
    "INPUT_CONFLICT",
  );
});

for (const requestId of ["resume", "promotion"]) {
  const create = {
    op: "issue.create",
    requestId,
    input: { title: "Legacy" },
    context: { actor },
  };
  test(`ordinary commands cannot reserve ${requestId}`, async () => {
    const { f, token, approval } = await resumed();
    using _db = f.db;
    expect((await resume(f, token.token, approval.id)).status).toBe(200);
    const other = await issued(f, otherTokenBody);
    const effects = f.observeEffects();
    expect(await command(f, other.token, create)).toMatchObject({
      status: 400,
      body: { error: { code: "INPUT_INVALID" } },
    });
    expect(effects().sqlWriteAttempts).toBe(0);
  });

  test(`stored ordinary ${requestId} receipts survive recovery and replay`, async () => {
    const { f, token, approval } = await resumed();
    using _db = f.db;
    expect((await resume(f, token.token, approval.id)).status).toBe(200);
    const other = await issued(f, otherTokenBody);
    const original = await command(f, other.token, {
      ...create,
      requestId: "ordinary",
    });
    expect(original.status).toBe(200);
    const row = commitRows(f).at(-1)!;
    const {
      format: _format,
      sequence: _sequence,
      ...frame
    } = JSON.parse(row.body) as Frame & { format: string; sequence: number };
    const id = prepareReceipt(
      "command",
      ["token", other.id, otherTokenBody.device],
      requestId,
      null,
    ).requestId;
    const outcome = { ...frame.outcome!, id };
    f.db.run("DELETE FROM cloud_v3_commits WHERE sequence=?", [row.sequence]);
    const db = writableStore(f.storage);
    append(db, f.seal(), recovered(db, f.seal()), [{ ...frame, outcome }]);
    f.restart();
    expect(outcomeOf(f, id)?.outcome).toEqual(outcome);
    const effects = f.observeEffects();
    expect(await command(f, other.token, create)).toEqual(original);
    expect(effects().sqlWriteAttempts).toBe(0);
  });
}

test("promotion and resume fit the final reserved rows and bytes at admission limits", async () => {
  const { f, token, approval, client, browser } = await awaiting();
  using _db = f.db;
  const usage = () => recovered(writableStore(f.storage), f.seal()).usage;
  const before = usage();
  const approve = (row: ApprovalRow) =>
    decideApproval(client, f, row, browser, "approve");
  expect(
    (await promote(f, token.token, (await approve(approval)).id)).status,
  ).toBe(200);
  const next = await approve(await requestedApproval(f, token.token));
  expect((await resume(f, token.token, next.id)).status).toBe(200);
  const after = usage();
  const rows = commitRows(f).slice(1);
  const used = {
    leases: 0,
    rows: rows.length,
    raw: rows.reduce((n, row) => n + Buffer.byteLength(row.body), 0),
    transcript: after.transcript - before.transcript,
    snapshot: after.snapshot - before.snapshot,
    directory: after.directory - before.directory,
  };
  const atLimit = add(cap, negate(remaining));
  expect(
    admits(
      atLimit,
      add(atLimit, used),
      remaining,
      empty,
      TEST_TRANSCRIPT_PAGES,
      TEST_BUCKET_FILL_BYTES,
      MINIMUM_SNAPSHOT_BUCKETS,
    ),
  ).toBe(true);
});

function withoutWork() {
  const original = { ...hosted };
  hosted.workRecords = undefined;
  hosted.records = (key) => {
    if (key === "work") throw new Error("Unavailable record family");
    return original.records(key);
  };
  return {
    [Symbol.dispose]() {
      Object.assign(hosted, original);
    },
  };
}

test("stored controls agree with work during replay", () => {
  const now = new Date(base).toISOString();
  const later = new Date(base + 1).toISOString();
  const global: LaneControlGlobal = {
    version: 1,
    incarnation: "a",
    epoch: 2,
    resumeAllEpoch: 1,
    stopAll: now,
  };
  const issue = {
    version: 1,
    incarnation: "a",
    id: "work-1",
    epoch: 2,
    stoppedAt: now,
  };
  const scope = { id: issue.id };
  const cases: (() => unknown)[] = [];
  function variants(row: object) {
    const rows = [row, { ...row, extra: true }];
    for (const key of Object.keys(row)) {
      const missing: Json = { ...row };
      delete missing[key];
      rows.push(missing, { ...row, [key]: false });
    }
    return rows;
  }
  for (const row of variants(global)) cases.push(() => storedControl(row));
  for (const row of variants(issue))
    cases.push(() => storedControl(global, row, scope));
  const max = Number.MAX_SAFE_INTEGER;
  for (const epoch of [-1, 0, 1, 2, 3, 1.5, max, max + 1]) {
    cases.push(
      () =>
        storedControl({ ...global, epoch, resumeAllEpoch: 0, stopAll: null }),
      () => storedControl({ ...global, resumeAllEpoch: epoch }),
      () => storedControl({ ...global, resumeAllEpoch: epoch, stopAll: null }),
      () => storedControl(global, { ...issue, epoch }, scope),
    );
  }
  for (const incarnation of [
    "",
    " a",
    "a ",
    "a\nb",
    "a\u007fb",
    "a".repeat(256),
    "a".repeat(257),
  ]) {
    cases.push(
      () => storedControl({ ...global, incarnation }),
      () => activationStop(incarnation, now),
    );
  }
  for (const id of [
    "bad",
    "work-",
    "work-0",
    "work-" + "1".repeat(251),
    "work-" + "1".repeat(252),
  ]) {
    cases.push(() => storedControl(global, { ...issue, id }, { id }));
  }
  cases.push(
    () => storedControl(global, issue, { id: "work-2" }),
    () => storedControl(global, { ...issue, incarnation: "b" }, scope),
    () => storedControl(global, { ...issue, stoppedAt: null }, scope),
    () => storedControl(global, issue),
    () => storedControl(global, null, scope),
    () => storedControl(global, undefined, scope),
  );
  const extraScope = { ...scope, extra: true };
  cases.push(
    () => storedControl(global, undefined, { id: "bad" }),
    () => storedControl(global, issue, extraScope),
    () =>
      storedControl(
        { ...global, epoch: max, resumeAllEpoch: max, stopAll: null },
        { ...issue, epoch: max },
        scope,
      ),
    () => storedControl({ ...global, version: 2 }),
    () => storedControl(global, { ...issue, version: 2 }, scope),
  );
  const lanes = hosted.records("work").lanes;
  function resumeCase(state: LaneControlGlobal, at: string, expiresAt: string) {
    cases.push(() => {
      if (!hosted.workRecords) return replayResume(state, at, expiresAt);
      const identity = { project: state.incarnation, policyIdentity: "owner" };
      const all = { all: true } as const;
      const result = lanes.transition(
        state,
        undefined,
        { action: "resume", scope: all },
        { ...identity, now: at },
        {
          ...identity,
          status: "verified",
          scope: all,
          incarnation: state.incarnation,
          epoch: state.epoch,
          expiresAt,
        },
      );
      return result.ok ? result.result.candidate.global : undefined;
    });
  }
  for (const time of [
    now,
    later,
    new Date(base - 1).toISOString(),
    "2026-11-20T12:00:00Z",
    "2026-02-30T00:00:00Z",
    "2026-11-20T14:00:00+02:00",
    "2026-11-20T12:00:00.1Z",
  ]) {
    cases.push(
      () => storedControl({ ...global, stopAll: time }),
      () => storedControl(global, { ...issue, stoppedAt: time }, scope),
      () => activationStop("a", time),
    );
    resumeCase(global, now, time);
    resumeCase(global, time, later);
  }
  resumeCase({ ...global, stopAll: null }, now, later);
  resumeCase({ ...global, epoch: max }, now, later);
  const answers = () => cases.map((run) => run());
  expect(cases.length).toBeGreaterThanOrEqual(60);
  const expected = answers();
  using _work = withoutWork();
  expect(answers()).toEqual(expected);
});

test("restore stop and resume replay without work but live resume needs work", async () => {
  const { f, token, approval } = await resumed();
  using _db = f.db;
  const db = writableStore(f.storage);
  const replay = () => {
    const image = recovered(db, f.seal());
    return { view: viewV3(image), control: readV3GlobalControl(db, image) };
  };
  const stopped = replay();
  expect(stopped.control.stopAll).toBeString();
  {
    using _work = withoutWork();
    expect(replay()).toEqual(stopped);
    const effects = f.observeEffects();
    expect(await resume(f, token.token, approval.id)).toMatchObject({
      status: 404,
      body: { error: { code: "UNKNOWN_COMMAND" } },
    });
    expect(effects().sqlAndKvIntact).toBe(true);
  }
  expect((await resume(f, token.token, approval.id)).status).toBe(200);
  await settleCheckpoint(f);
  expect(commitRows(f)).toHaveLength(0);
  const running = replay();
  expect(running.control.stopAll).toBeNull();
  using _work = withoutWork();
  expect(replay()).toEqual(running);
});
