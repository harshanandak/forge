import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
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
import { promoteV3 } from "../../cloud/src/v3-promote.ts";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { receiptScope } from "../../cloud/src/issue-request-id.ts";
import { PAGE_BYTES, readV3Value, viewV3 } from "../../cloud/src/v3-store.ts";
import {
  type ApprovalFields,
  approvalPayloadDigest,
  signApproval,
  signTicket,
  verifyApproval,
} from "../../cloud/src/v3-seal.ts";
import type { IdentityClaims } from "../../src/ports/identity.ts";
import { testIdentityVerifier } from "../contract/lib/identity-verifier.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
} from "../../src/core/config/pointer.ts";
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
const otherTokenBody = { device: "laptop", session: "run-2", ttlMs: HOUR };
const promoteCookie = "__Host-forge_promote";
const note = { operation: "fixture.note", time: 1, events: [] };
const ownerHeaders = {
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(base + 7_200_000),
};
const create = {
  op: "issue.create",
  requestId: "create",
  input: { title: "Before" },
  context: { actor: { kind: "agent", id: "fixture" } },
};
const stoppedMessage = {
  code: "INPUT_CONFLICT",
  message: "The project is stopped",
};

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
  operation: row.operation as "restore.promote",
  operationDigest: row.operation_digest as string,
  tokenId: row.token_id as string,
  device: row.device as string,
  session: row.session as string,
  controlEpoch: row.control_epoch as 1,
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

async function activated(f: Fixture, streams = false) {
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
  if (streams)
    pages.push({
      id: "stream:0",
      body: JSON.stringify([
        [0, "old", 0, 0, null, 0],
        [5, 1, 0, 0, 0, 0],
      ]),
    });
  const upload = portableUpload(
    f,
    { ...portable, pages },
    streams ? "forge-cloud-portable/5" : undefined,
  );
  for (const page of pages.keys())
    expect((await upload(page)).status).toBe(200);
  source.db.close();
}

interface Ports {
  readonly begins: [string, string][];
  readonly verifies: string[];
  readonly claims: { hash: string; until: number }[];
  readonly upstream: DeviceUpstream;
  readonly redemption: NonNullable<DeviceBrowserOptions["redemption"]>;
}

function ports(): Ports {
  const begins: [string, string][] = [];
  const verifies: string[] = [];
  const claims: { hash: string; until: number }[] = [];
  const claimsOf = (): IdentityClaims => ({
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
    claimOnce: (hash: string, until: number) => {
      claims.push({ hash, until });
      return Promise.resolve(true);
    },
  };
  return { begins, verifies, claims, upstream, redemption };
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
    {
      authorization: `Bearer ${token}`,
    },
  );
  expect(reply.status).toBe(200);
  const value = (
    reply.body as {
      value: { approval: string; expiresAt: number; url: string };
    }
  ).value;
  expect(value.url).toBe(`/promote-approval?id=${value.approval}`);
  expect(value.expiresAt).toBe(base + LIFETIME);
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
    issuedAt: base,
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

async function awaiting(streams = false) {
  const f = guardFixture(ownerEnv);
  await activated(f, streams);
  const browser = ports();
  const client = clientOf(f, browser);
  const token = await issued(f);
  const approval = await requestedApproval(f, token.token);
  return { f, browser, client, token, approval };
}

async function approved(streams = false) {
  const ready = await awaiting(streams);
  const row = await decideApproval(
    ready.client,
    ready.f,
    ready.approval,
    ready.browser,
    "approve",
  );
  return { ...ready, approval: row };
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

test("an approved promotion writes the pinned frame outcome and generation two root", async () => {
  const { f, token, approval } = await approved();
  using _db = f.db;
  const before = rootOf(f);
  const activation = commitRows(f).at(-1)!;
  const activatedAt = frameOf(activation).time as number;
  const reply = await promote(f, token.token, approval.id);
  expect(reply.status).toBe(200);
  const sequence = activation.sequence + 1;
  const result = { state: "promoted", stopped: true, sequence };
  expect(reply.body).toEqual({ ok: true, value: result });

  const rows = commitRows(f);
  expect(rows).toHaveLength(2);
  const promoteRow = rows[1]!;
  expect(promoteRow.sequence).toBe(sequence);
  const body = promoteRow.body;
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(4096);
  const frame = frameOf(promoteRow);
  expect(canonicalJson(frame)).toBe(body);
  expect(Object.keys(frame).sort().join()).toBe(
    "activationDigest,approval,events,format,operation,outcome,sequence,time",
  );
  expect(frame.format).toBe("forge-cloud-commit/3");
  expect(frame.operation).toBe("restore.promote");
  expect(frame.sequence).toBe(sequence);
  expect(frame.time).toBe(base);
  expect(frame.activationDigest).toBe(digestBytes(activation.body));
  expect(frame.events).toEqual([
    {
      type: "restore.promote",
      actor: "owner",
      at: new Date(base).toISOString(),
    },
  ]);

  const row = approvalRows(f)[0]!;
  expect(row.status).toBe("spent");
  expect(row.spent_at).toBe(base);
  expect(verifyApproval(f.seal(), fieldsOf(row), row.mac as string)).toBe(true);
  const approver = digestValue([
    ownerEnv.CLERK_ISSUER,
    ownerEnv.FORGE_OWNER_SUBJECT,
  ]);
  expect(approver).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(approver).toHaveLength(71);
  expect(frame.approval).toEqual({
    id: approval.id,
    operationDigest: digestValue(["restore.promote", frame.activationDigest]),
    approver,
    approvedAt: row.decided_at,
    expiresAt: row.expires_at,
  });
  expect(row.decided_at as number).toBeGreaterThanOrEqual(activatedAt);
  expect(row.decided_at as number).toBeLessThanOrEqual(frame.time as number);
  expect(frame.time as number).toBeLessThan(row.expires_at as number);
  expect(
    (row.expires_at as number) - (row.decided_at as number),
  ).toBeLessThanOrEqual(LIFETIME);

  const principal = ["token", token.id, "laptop"] as const;
  const receipt = prepareReceipt(
    "command",
    principal,
    "promotion",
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
  expect(receipt.requestId).toMatch(/^c2:[0-9a-f]{64}$/);
  expect(base + HOUR).toBeGreaterThan(frame.time as number);

  const after = rootOf(f);
  const {
    activationDigest: _beforeActivation,
    generation: beforeGeneration,
    parentDigest: _beforeParent,
    ...beforeRest
  } = before;
  const {
    activationDigest: _afterActivation,
    generation: afterGeneration,
    parentDigest: afterParent,
    ...afterRest
  } = after;
  expect(beforeGeneration).toBe(1);
  expect(afterGeneration).toBe(2);
  expect(afterParent).toBe(digestValue(before));
  expect(afterRest).toEqual(beforeRest);
  expect(afterRest.coveredHead).toBe(before.coveredHead);
  expect(afterRest.eventWatermark).toBe(before.eventWatermark);

  const view = await f.send(probe);
  expect(view.status).toBe(200);
  f.restart();
  const cold = recovered(writableStore(f.storage), f.seal());
  expect(view.body).toEqual({ ok: true, value: viewV3(cold) });
  expect(cold.head).toBe(sequence);
  expect(cold.root.coveredHead).toBe(before.coveredHead as number);
  expect(cold.eventWatermark).toBe((before.eventWatermark as number) + 2);
  expect(cold.root.activationDigest).toBeUndefined();
  expect(cold.entries.outcome.has(receipt.requestId)).toBe(true);
  expect(outcomeOf(f, receipt.requestId) as unknown).toEqual({
    outcome: frame.outcome,
    time: base,
  });
});

test("promotion checks device and session again as defence in depth after approval binding", async () => {
  const { f, token, approval } = await approved();
  using _db = f.db;
  const db = writableStore(f.storage);
  const seal = f.seal();
  for (const mismatch of [{ device: "other" }, { session: "other" }]) {
    expect(() =>
      promoteV3({
        db,
        seal,
        image: recovered(db, seal),
        project: "a",
        admit: Project.admitLeaseRequest,
        now: base,
        token: {
          ...tokenBody,
          id: token.id,
          expiresAt: base + HOUR,
          ...mismatch,
        },
        policyIdentity: fieldsOf(approval).policyIdentity,
        approval: approval.id,
      }),
    ).toThrow("The promotion approval belongs to another device session");
  }
});

test("a binding mismatch refuses the promotion and writes nothing", async () => {
  const rotated = await approved();
  using _rotated = rotated.f.db;
  rotated.f.env.CLERK_ISSUER = "https://rotated.example";
  await expectRefusal(
    rotated.f,
    () => promote(rotated.f, rotated.token.token, rotated.approval.id),
    409,
    "INPUT_CONFLICT",
  );

  const sameDevice = await approved();
  using _sameDevice = sameDevice.f.db;
  const other = await issued(sameDevice.f, otherTokenBody);
  await expectRefusal(
    sameDevice.f,
    () => promote(sameDevice.f, other.token, sameDevice.approval.id),
    409,
    "INPUT_CONFLICT",
  );

  const otherSession = await approved();
  using _otherSession = otherSession.f.db;
  replaceApproval(otherSession.f, otherSession.approval, {
    session: "other-session",
  });
  await expectRefusal(
    otherSession.f,
    () =>
      promote(
        otherSession.f,
        otherSession.token.token,
        otherSession.approval.id,
      ),
    409,
    "INPUT_CONFLICT",
  );
});

test("a promotion approval that is pending denied spent or expired is refused", async () => {
  const pending = await awaiting();
  using _pending = pending.f.db;
  await expectRefusal(
    pending.f,
    () => promote(pending.f, pending.token.token, pending.approval.id),
    409,
    "APPROVAL_REQUIRED",
  );

  const denied = await awaiting();
  using _denied = denied.f.db;
  await decideApproval(
    denied.client,
    denied.f,
    denied.approval,
    denied.browser,
    "deny",
  );
  await expectRefusal(
    denied.f,
    () => promote(denied.f, denied.token.token, denied.approval.id),
    409,
    "APPROVAL_REQUIRED",
  );

  const spent = await approved();
  using _spent = spent.f.db;
  replaceApproval(spent.f, spent.approval, {
    status: "spent",
    spentAt: base + 1,
  });
  await expectRefusal(
    spent.f,
    () => promote(spent.f, spent.token.token, spent.approval.id),
    409,
    "APPROVAL_REQUIRED",
  );

  const expired = await approved();
  using _expired = expired.f.db;
  setSystemTime(base + LIFETIME);
  await expectRefusal(
    expired.f,
    () => promote(expired.f, expired.token.token, expired.approval.id),
    409,
    "APPROVAL_REQUIRED",
  );
});

test("promotion leaves an oversized activation body in storage", async () => {
  const { f, token, approval } = await approved();
  using _db = f.db;
  const query = f.storage.sql.exec.bind(f.storage.sql);
  let projected: unknown;
  f.storage.sql.exec = (sql, ...args) => {
    if (!sql.includes("FROM cloud_v3_commits WHERE sequence=?"))
      return query(sql, ...args);
    f.db.run("UPDATE cloud_v3_commits SET body=?", [
      " ".repeat(PAGE_BYTES + 1),
    ]);
    const rows = query(sql, ...args).toArray();
    projected = rows[0]?.body;
    return { toArray: () => rows };
  };
  const reply = await promote(f, token.token, approval.id);
  expect(projected === null).toBe(true);
  expect(reply.body.error?.code).toBe("UNAVAILABLE");
});

test("an approval already spent at the conditional update rolls back the promotion and root", async () => {
  const { f, token, approval } = await approved();
  using _db = f.db;
  const before = [rootBody(f), commitRows(f), approvalRows(f)];
  f.db.run(`CREATE TRIGGER spend_first AFTER UPDATE ON cloud_v3_root
    BEGIN UPDATE cloud_v3_approvals SET status='spent'; END`);
  const reply = await promote(f, token.token, approval.id);
  expect(reply.body.error).toMatchObject({
    code: "UNAVAILABLE",
    message: "Cloud v3 approval storage is unavailable",
  });
  expect([rootBody(f), commitRows(f), approvalRows(f)]).toEqual(before);
});

test("a concurrent duplicate promotion replays the first outcome", async () => {
  const { f, token, approval } = await approved();
  using _db = f.db;
  const [a, b] = await Promise.all([
    f.fetch(promoteRequest(token.token, approval.id)),
    f.fetch(promoteRequest(token.token, approval.id)),
  ]);
  expect(a.status).toBe(200);
  expect(b.status).toBe(200);
  expect(await b.json()).toEqual(await a.json());
  expect(commitRows(f)).toHaveLength(2);
  expect(rootOf(f).generation).toBe(2);
  expect(approvalRows(f)[0]!.status).toBe("spent");
  expect(approvalRows(f)[0]!.spent_at).toBe(base);
});

test("a fault between the commit insert and the root update leaves no partial state", async () => {
  let armed = false;
  const f = fixture((sql) => {
    if (armed && sql.startsWith("UPDATE cloud_v3_root"))
      throw new Error("injected root update fault");
  }, ownerEnv);
  using _db = f.db;
  await activated(f);
  const browser = ports();
  const client = clientOf(f, browser);
  const token = await issued(f);
  const approval = await requestedApproval(f, token.token);
  await decideApproval(client, f, approval, browser, "approve");
  const before = {
    root: rootBody(f),
    commits: commitRows(f),
    approvals: approvalRows(f),
  };
  armed = true;
  const reply = await promote(f, token.token, approval.id);
  armed = false;
  expect(reply.status).toBe(500);
  expect(reply.body.error).toMatchObject({ code: "INTERNAL" });
  expect(rootBody(f)).toBe(before.root);
  expect(commitRows(f)).toEqual(before.commits);
  expect(approvalRows(f)).toEqual(before.approvals);
});

test("an exact retry replays the stored outcome and other inputs conflict", async () => {
  const { f, token, approval } = await approved();
  using _db = f.db;
  const second = await requestedApproval(f, token.token);
  const browser = ports();
  await decideApproval(clientOf(f, browser), f, second, browser, "approve");
  const first = await promote(f, token.token, approval.id);
  expect(first.status).toBe(200);

  const effects = f.observeEffects();
  const retry = await promote(f, token.token, approval.id);
  expect(retry.status).toBe(200);
  expect(retry.body).toEqual(first.body);
  expect(effects()).toMatchObject({
    sqlWriteAttempts: 0,
    sqlAndKvIntact: true,
  });

  await expectRefusal(
    f,
    () => promote(f, token.token, second.id),
    409,
    "INPUT_CONFLICT",
  );

  const other = await issued(f, {
    device: "phone",
    session: "run-9",
    ttlMs: HOUR,
  });
  const reply = await promote(f, other.token, approval.id);
  expect(reply.status).toBe(409);
  expect(reply.body.error).toMatchObject({
    code: "INPUT_CONFLICT",
    message: "The restored project is not awaiting promotion",
  });
  expect(reply.body.value).toBeUndefined();
});

test("after promotion writes are refused until resume and reads are allowed", async () => {
  const { f, token, approval } = await approved();
  using _db = f.db;
  expect((await promote(f, token.token, approval.id)).status).toBe(200);
  const before = commitRows(f).map(({ body }) => body);
  const stoppedWrite = async (
    reply: Promise<{ status: number; body: unknown }>,
  ) => {
    const settled = await reply;
    expect(settled.status).toBe(409);
    expect(settled.body).toMatchObject({ error: stoppedMessage });
  };
  await stoppedWrite(f.send(`${probe}/command`, create, ownerHeaders));
  await stoppedWrite(f.send(`${probe}/commits`, { frames: [note] }));
  await stoppedWrite(
    f.send(
      `${probe}/claim`,
      {
        subject: "issue:work-other",
        holder: {
          actor: { kind: "agent", id: "fixture" },
          session: { id: "fixture" },
        },
        requestId: "stopped-lease-claim",
        ttlMs: HOUR,
      },
      ownerHeaders,
    ),
  );
  expect(commitRows(f).map(({ body }) => body)).toEqual(before);
  const holder = await f.send("holder?subject=issue:work-1", undefined, {
    authorization: `Bearer ${token.token}`,
  });
  expect(holder.status).toBe(200);
  const status = await f.send("status");
  expect(status.status).toBe(200);
  expect(status.body).toMatchObject({
    ok: true,
    value: { initialized: true, stopped: true },
  });
});

test("status and export behave after a post promotion checkpoint", async () => {
  const { f, token, approval } = await approved();
  using _db = f.db;
  expect((await promote(f, token.token, approval.id)).status).toBe(200);
  const sequence = commitRows(f).at(-1)!.sequence;
  for (let i = 0; i < 8; i++) {
    const step = await f.send(`${probe}/checkpoint`, {});
    expect(step.status).toBe(200);
    if (!(step.body as { value: { more: boolean } }).value.more) break;
  }
  expect(commitRows(f)).toEqual([]);
  const cold = recovered(writableStore(f.storage), f.seal());
  expect(cold.head).toBe(sequence);
  expect(cold.root.coveredHead).toBe(sequence);
  expect(cold.root.generation).toBeGreaterThan(2);
  const status = await f.send("status");
  expect(status.status).toBe(200);
  expect(status.body).toMatchObject({
    ok: true,
    value: {
      initialized: true,
      stopped: true,
      v3: { activated: false, coveredHead: sequence },
      restore: { staged: 3, next: 3 },
    },
  });
  const exported = await f.fetch(
    new Request(`${origin}/p/a/export`, { method: "POST" }),
  );
  expect(exported.status).toBe(200);
  const value = (
    (await exported.json()) as {
      value: { manifest: { format: string; head: number }; pages: unknown[] };
    }
  ).value;
  expect(value.manifest.format).toBe("forge-cloud-portable/5");
  expect(value.manifest.head).toBe(sequence);
  expect(value.pages).toHaveLength(3);
  const view = await f.send(probe);
  expect(view.status).toBe(200);
  expect(view.body).toEqual({ ok: true, value: viewV3(cold) });
});

test("the promote and resume routes ship without testV3", async () => {
  const { f, token, approval } = await approved();
  using _db = f.db;
  const production = new Project({ ...f.context, testV3: false }, f.env);
  const promoted = await production.fetch(
    promoteRequest(token.token, approval.id),
  );
  expect(promoted.status).toBe(200);
  expect(await promoted.json()).toEqual({
    ok: true,
    value: { state: "promoted", stopped: true, sequence: 3 },
  });
  expect(commitRows(f)).toHaveLength(2);
  expect(rootOf(f).generation).toBe(2);
  const resumeApproval = await requestedApproval(f, token.token);
  const browser = ports();
  const decided = await decideApproval(
    clientOf(f, browser),
    f,
    resumeApproval,
    browser,
    "approve",
  );
  const resumed = await production.fetch(
    resumeRequest(token.token, decided.id),
  );
  expect(resumed.status).toBe(200);
  expect(await resumed.json()).toEqual({
    ok: true,
    value: { state: "resumed", stopped: false, sequence: 4 },
  });
  expect(approvalRows(f).find(({ id }) => id === decided.id)!.status).toBe(
    "spent",
  );
});

test("promotion releases stream bodies only after activation", async () => {
  const { f, token, approval } = await approved(true);
  using _db = f.db;
  const body = () =>
    writableStore(f.storage).get(
      "SELECT body FROM cloud_v3_restore WHERE id='stream:0'",
    )?.body;
  expect(body()).toBeTruthy();
  expect((await promote(f, token.token, approval.id)).status).toBe(200);
  expect(body()).toBe("");
});
