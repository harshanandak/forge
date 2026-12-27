import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import {
  hasUnsupportedCallbackState,
  isDeviceCallback,
  type DeviceBrowserOptions,
  type DeviceUpstream,
} from "../../cloud/src/auth/device-browser.ts";
import { isPromoteCallback as promoteCallbackMatcher } from "../../cloud/src/auth/promote-browser.ts";
import { Project } from "../../cloud/src/project.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { approvalBinding } from "../../cloud/src/v3-approvals.ts";
import {
  type ApprovalFields,
  approvalPayloadDigest,
  signApproval,
  signTicket,
  verifyApproval,
} from "../../cloud/src/v3-seal.ts";
import type { IdentityClaims } from "../../src/ports/identity.ts";
import { testIdentityVerifier } from "../contract/lib/identity-verifier.ts";
import { digestValue, canonicalJson } from "../../src/core/config/pointer.ts";
import { watchAgentAudit } from "./auth/agent-audit.fixture.ts";
import {
  guardFixture,
  noWrites,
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
const promoteStatePrefix = "forge-promote.";
const deviceStatePrefix = "forge-device.";
const promoteCookie = "__Host-forge_promote";
const PROMOTE_AGENT = "agt_promote_test";
const PROMOTE_TASK = "task_promote_test";
const note = { operation: "fixture.note", time: 1, events: [] };

beforeEach(() => setSystemTime(base));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type ApprovalRow = Record<string, unknown> & { id: string };

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const browserValue = () => randomBytes(32).toString("base64url");
const cookiePair = (value: string) => `${promoteCookie}=${value}`;
const approvalRows = (f: Fixture) =>
  f.db
    .query<ApprovalRow, []>("SELECT * FROM cloud_v3_approvals ORDER BY id")
    .all();
const browserRows = (f: Fixture) =>
  f.db
    .query(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name='cloud_v3_approval_browser'",
    )
    .all().length === 0
    ? []
    : f.db
        .query<Record<string, unknown>, []>(
          "SELECT * FROM cloud_v3_approval_browser ORDER BY state_hash",
        )
        .all();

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

const activationTime = (f: Fixture) => {
  const rows = f.db
    .query<{ body: string }, []>(
      "SELECT body FROM cloud_v3_commits ORDER BY sequence",
    )
    .all();
  const frames = rows.map((row) => JSON.parse(row.body) as Json);
  const activation = frames.find(
    (frame) => frame.operation === "restore.activate",
  );
  expect(activation).toBeDefined();
  return activation!.time as number;
};

type Json = Record<string, unknown>;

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
  const claimsOf = (name: string): IdentityClaims => ({
    issuer: "https://clerk.example",
    subject: "user_Owner1",
    audience: "client",
    expiresAt: name === "expired" ? base - 1 : base + HOUR,
    authenticatedAt: base - 1_000,
    ...(name === "other-subject" ? { subject: "user_Other" } : {}),
    ...(name === "other-issuer" ? { issuer: "https://other.example" } : {}),
    ...(name === "wrong-audience" ? { audience: "elsewhere" } : {}),
    ...(name === "agent"
      ? { agent: { id: PROMOTE_AGENT, taskId: PROMOTE_TASK } }
      : {}),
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
        new Map([[proof, claimsOf(proof)]]),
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

async function issued(f: Fixture) {
  const reply = await f.send("devices", tokenBody);
  expect(reply.status).toBe(200);
  return (reply.body as { value: { id: string; token: string } }).value;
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
  expect(value.expiresAt).toBe(base + 600_000);
  const rows = approvalRows(f).filter(({ id }) => id === value.approval);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function honestChoice(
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
  return { jar, state };
}

const callbackRequest = (state: string, jar: string, proof = "owner") =>
  new Request(`${origin}/callback?${new URLSearchParams({ state, proof })}`, {
    headers: { Cookie: jar },
  });

async function expectRefused(
  f: Fixture,
  send: () => Promise<Response>,
  status: number,
  code: string,
) {
  const approvals = approvalRows(f);
  const browsers = browserRows(f);
  const effects = f.observeEffects();
  const response = await send();
  expect(response.status).toBe(status);
  const payload = (await response.json()) as {
    error?: { code: string };
  };
  expect(payload.error?.code).toBe(code);
  expect(approvalRows(f)).toEqual(approvals);
  expect(browserRows(f)).toEqual(browsers);
  expect(effects()).toEqual(noWrites);
}

function decisionCase(
  name: string,
  run: (
    f: Fixture,
    client: Project,
    browser: Ports,
    approval: ApprovalRow,
  ) => Promise<void>,
) {
  test(name, async () => {
    const f = guardFixture(ownerEnv);
    using _db = f.db;
    await activated(f);
    const browser = ports();
    const client = clientOf(f, browser);
    const token = await issued(f);
    const approval = await requestedApproval(f, token.token);
    await run(f, client, browser, approval);
  });
}

decisionCase(
  "CONTROL D1 an owner callback approves the pending promotion",
  async (f, client, browser, approval) => {
    const choice = await honestChoice(client, f, approval, browser, "approve");
    const effects = f.observeEffects();
    const response = await client.fetch(
      callbackRequest(choice.state, choice.jar),
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("<code>approved</code>");
    const rows = approvalRows(f);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.status).toBe("approved");
    expect(row.decided_at).toBe(base);
    expect(row.decider_issuer).toBe("https://clerk.example");
    expect(row.decider_subject).toBe("user_Owner1");
    expect(row.spent_at).toBeNull();
    expect(verifyApproval(f.seal(), fieldsOf(row), row.mac as string)).toBe(
      true,
    );
    const browsers = browserRows(f);
    expect(browsers).toHaveLength(1);
    expect(browsers[0]!.used_at).toBe(base);
    expect(effects()).toMatchObject({ alarmWrites: 0 });
  },
);

decisionCase(
  "CONTROL D2 an owner callback denies the pending promotion",
  async (f, client, browser, approval) => {
    const choice = await honestChoice(client, f, approval, browser, "deny");
    const response = await client.fetch(
      callbackRequest(choice.state, choice.jar),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<code>denied</code>");
    const rows = approvalRows(f);
    expect(rows[0]!.status).toBe("denied");
    expect(rows[0]!.decider_subject).toBe("user_Owner1");
    expect(
      verifyApproval(f.seal(), fieldsOf(rows[0]!), rows[0]!.mac as string),
    ).toBe(true);
    expect(browserRows(f)[0]!.used_at).toBe(base);
  },
);

decisionCase(
  "CONTROL D3 the approval row carries the invariants the promote frame needs",
  async (f, client, browser, approval) => {
    const choice = await honestChoice(client, f, approval, browser, "approve");
    await client.fetch(callbackRequest(choice.state, choice.jar));
    const fields = fieldsOf(approvalRows(f)[0]!);
    expect(fields.operationDigest).toBe(
      digestValue(["restore.promote", fields.activationDigest]),
    );
    const approver = digestValue([fields.deciderIssuer, fields.deciderSubject]);
    expect(approver).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(approver).toHaveLength(71);
    const activatedAt = activationTime(f);
    expect(fields.decidedAt).not.toBeNull();
    expect(fields.decidedAt!).toBeGreaterThanOrEqual(activatedAt);
    expect(fields.decidedAt!).toBeLessThan(fields.expiresAt);
    expect(fields.expiresAt - fields.decidedAt!).toBeLessThanOrEqual(600_000);
  },
);

for (const [proof, status, code] of [
  ["other-subject", 403, "AUTH_FORBIDDEN"],
  ["other-issuer", 403, "AUTH_FORBIDDEN"],
  ["wrong-audience", 401, "AUTH_INVALID"],
  ["expired", 401, "AUTH_INVALID"],
] as const) {
  decisionCase(
    `RED D4 a ${proof} identity writes nothing`,
    async (f, client, browser, approval) => {
      const choice = await honestChoice(
        client,
        f,
        approval,
        browser,
        "approve",
      );
      await expectRefused(
        f,
        () => client.fetch(callbackRequest(choice.state, choice.jar, proof)),
        status,
        code,
      );
      expect(approvalRows(f)[0]!.status).toBe("pending");
      expect(browserRows(f)[0]!.used_at).toBeNull();
    },
  );
}

decisionCase(
  "RED D4 a verified owner agent session cannot decide a promotion",
  async (f, client, browser, approval) => {
    const audit = watchAgentAudit();
    try {
      const choice = await honestChoice(
        client,
        f,
        approval,
        browser,
        "approve",
      );
      await expectRefused(
        f,
        () => client.fetch(callbackRequest(choice.state, choice.jar, "agent")),
        403,
        "AUTH_FORBIDDEN",
      );
      expect(approvalRows(f)[0]!.status).toBe("pending");
      expect(browserRows(f)[0]!.used_at).toBeNull();
      const rows = audit.rows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        source: "web",
        action: "promotion",
        decision: "denied",
        agentHash: sha(PROMOTE_AGENT),
        taskHash: sha(PROMOTE_TASK),
      });
      expect(JSON.stringify(rows[0])).not.toContain(PROMOTE_AGENT);
      expect(JSON.stringify(rows[0])).not.toContain(PROMOTE_TASK);
    } finally {
      audit.restore();
    }
  },
);

const bindingEdits: [string, object][] = [
  ["project", { project: "b" }],
  ["incarnation", { incarnation: "other-incarnation" }],
  ["restore epoch", { restoreEpoch: "other-epoch" }],
  [
    "activation digest",
    {
      activationDigest: digestValue(["other-activation"]),
      operationDigest: digestValue([
        "restore.promote",
        digestValue(["other-activation"]),
      ]),
    },
  ],
  ["policy identity", { policyIdentity: digestValue(["other-policy"]) }],
  ["token id", { tokenId: "0".repeat(16) }],
  ["device", { device: "other-device" }],
  ["session", { session: "other-session" }],
];

for (const [variant, patch] of bindingEdits) {
  decisionCase(
    `RED D5 a ${variant} binding mismatch after the network await writes nothing`,
    async (f, client, browser, approval) => {
      const choice = await honestChoice(
        client,
        f,
        approval,
        browser,
        "approve",
      );
      replaceApproval(f, approval, patch);
      await expectRefused(
        f,
        () => client.fetch(callbackRequest(choice.state, choice.jar)),
        409,
        "INPUT_CONFLICT",
      );
      expect(browserRows(f)[0]!.used_at).toBeNull();
    },
  );
}

decisionCase(
  "RED D5 a control epoch binding mismatch after the network await writes nothing",
  async (f, client, browser, approval) => {
    const choice = await honestChoice(client, f, approval, browser, "approve");
    replaceApproval(f, approval, { controlEpoch: 2 });
    await expectRefused(
      f,
      () => client.fetch(callbackRequest(choice.state, choice.jar)),
      503,
      "UNAVAILABLE",
    );
    expect(browserRows(f)[0]!.used_at).toBeNull();
  },
);

test("RED D5 a null stopAll binding is refused by the shared checker", async () => {
  const f = guardFixture(ownerEnv);
  using _db = f.db;
  await activated(f);
  const token = await issued(f);
  const approval = await requestedApproval(f, token.token);
  const image = recovered(writableStore(f.storage), f.seal());
  const context = {
    db: writableStore(f.storage),
    seal: f.seal(),
    project: "a",
    image: () => image,
    policyIdentity: () =>
      digestValue([
        ownerEnv.CLERK_ISSUER,
        ownerEnv.FORGE_OWNER_SUBJECT,
        ownerEnv.CLERK_CLIENT_ID,
      ]),
  };
  expect(() =>
    approvalBinding(context, fieldsOf(approval), base),
  ).not.toThrow();
  const control = image.entries.control.get("global") as {
    value: Json;
  };
  expect(control.value.stopAll).not.toBeNull();
  const resumed = {
    ...control.value,
    stopAll: null,
    epoch: 1,
    resumeAllEpoch: 1,
  };
  image.entries.control.set("global", { value: resumed });
  let refusal: unknown;
  try {
    approvalBinding(context, fieldsOf(approval), base);
  } catch (error) {
    refusal = error;
  }
  expect((refusal as { error?: { code?: string } })?.error?.code).toBe(
    "INPUT_CONFLICT",
  );
});

decisionCase(
  "CONTROL D6 a bound replay after token expiry returns the decision without writes",
  async (f, client, browser, approval) => {
    const choice = await honestChoice(client, f, approval, browser, "approve");
    expect(
      (await client.fetch(callbackRequest(choice.state, choice.jar))).status,
    ).toBe(200);
    setSystemTime(base + HOUR);
    const approvals = approvalRows(f);
    const browsers = browserRows(f);
    const effects = f.observeEffects();
    const response = await client.fetch(
      callbackRequest(choice.state, choice.jar),
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("already decided");
    expect(html).toContain("<code>approved</code>");
    expect(approvalRows(f)).toEqual(approvals);
    expect(browserRows(f)).toEqual(browsers);
    expect(effects()).toEqual(noWrites);
  },
);

decisionCase(
  "a used browser row cannot replay another request with the same approval id",
  async (f, client, browser, approval) => {
    const choice = await honestChoice(client, f, approval, browser, "deny");
    const send = () => client.fetch(callbackRequest(choice.state, choice.jar));
    expect((await send()).status).toBe(200);
    await expectRefused(
      f,
      () => client.fetch(callbackRequest(choice.state, "")),
      401,
      "AUTH_INVALID",
    );
    replaceApproval(f, approvalRows(f)[0]!, {
      requestedAt: base - 1,
      expiresAt: base + 599_999,
    });
    await expectRefused(f, send, 401, "AUTH_INVALID");
  },
);

decisionCase(
  "RED D7 a concurrent decision that already moved the row writes nothing else",
  async (f, client, browser, approval) => {
    const choice = await honestChoice(client, f, approval, browser, "approve");
    const concurrent = replaceApproval(f, approval, {
      status: "approved",
      decidedAt: base,
      deciderIssuer: ownerEnv.CLERK_ISSUER,
      deciderSubject: ownerEnv.FORGE_OWNER_SUBJECT,
    });
    await expectRefused(
      f,
      () => client.fetch(callbackRequest(choice.state, choice.jar)),
      409,
      "APPROVAL_REQUIRED",
    );
    expect(browser.claims).toHaveLength(0);
    expect(browser.verifies).toHaveLength(0);
    const rows = approvalRows(f);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.mac).toBe(concurrent.mac);
    expect(rows[0]!.status).toBe("approved");
    expect(browserRows(f)[0]!.used_at).toBeNull();
  },
);

decisionCase(
  "expired approvals consume no claim or sign-in",
  async (f, client, browser, approval) => {
    const choice = await honestChoice(client, f, approval, browser, "approve");
    setSystemTime(base + 600_000);
    await expectRefused(
      f,
      () => client.fetch(callbackRequest(choice.state, choice.jar)),
      409,
      "APPROVAL_REQUIRED",
    );
    expect(browser.claims).toHaveLength(0);
    expect(browser.verifies).toHaveLength(0);
  },
);

decisionCase(
  "retryable promotion callback storage failures require reconciliation",
  async (f, client, browser, approval) => {
    const choice = await honestChoice(client, f, approval, browser, "approve");
    const query = f.storage.sql.exec.bind(f.storage.sql);
    f.storage.sql.exec = (statement, ...bindings) => {
      if (
        !statement.includes("FROM cloud_v3_approval_browser WHERE state_hash")
      )
        return query(statement, ...bindings);
      throw Object.assign(new Error("storage interrupted"), {
        retryable: true,
      });
    };
    const response = await client.fetch(
      callbackRequest(choice.state, choice.jar),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { retry: "reconcile_first" },
    });
  },
);

decisionCase(
  "RED D8 routing is exclusive: each handler refuses the other prefix",
  async (f, client) => {
    const promoteState = `${promoteStatePrefix}${browserValue()}`;
    const deviceState = `${deviceStatePrefix}${browserValue()}`;
    expect(
      isDeviceCallback(new Request(`${origin}/callback?state=${promoteState}`)),
    ).toBe(false);
    expect(
      promoteCallbackMatcher(
        new Request(`${origin}/callback?state=${deviceState}`),
      ),
    ).toBe(false);
    expect(
      hasUnsupportedCallbackState(
        new URL(`${origin}/callback?state=${promoteState}`),
      ),
    ).toBe(false);
    await expectRefused(
      f,
      () =>
        client.fetch(new Request(`${origin}/callback?state=${deviceState}`)),
      503,
      "AUTH_CONFIG_UNAVAILABLE",
    );
    await expectRefused(
      f,
      () =>
        client.fetch(
          new Request(
            `${origin}/callback?${new URLSearchParams([
              ["state", promoteState],
              ["state", promoteState],
            ])}`,
          ),
        ),
      404,
      "UNKNOWN_COMMAND",
    );
  },
);

test("RED D9 the worker forwards the promotion routes through the admitted-project gate", async () => {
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
  const promotion = await call(
    new Request(`${origin}/p/a/promotion`, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}` },
      body: "{}",
    }),
  );
  expect(promotion.status).toBe(200);
  const rows = approvalRows(f);
  expect(rows).toHaveLength(1);
  const approval = rows[0]!;
  expect(approval.status).toBe("pending");
  const legacy = await call(
    new Request(`${origin}/p/a/promote/approval`, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}` },
      body: "{}",
    }),
  );
  expect(legacy.status).toBe(404);
  expect((legacy.body as { error: { code: string } }).error.code).toBe(
    "UNKNOWN_COMMAND",
  );
  const other = await call(
    new Request(`${origin}/p/b/promotion`, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}` },
      body: "{}",
    }),
  );
  expect(other.status).toBe(403);
  expect((other.body as { error: { code: string } }).error.code).toBe(
    "AUTH_FORBIDDEN",
  );
  const duplicate = await createWorker().fetch(
    new Request(
      `${origin}/callback?state=${promoteStatePrefix}${browserValue()}&state=other`,
    ),
    bindings,
  );
  expect(duplicate.status).toBe(404);
  const forwarded = await call(
    new Request(
      `${origin}/callback?state=${promoteStatePrefix}${browserValue()}`,
    ),
  );
  expect(forwarded.status).toBe(401);
  expect((forwarded.body as { error?: { code?: string } }).error?.code).toBe(
    "AUTH_INVALID",
  );
  const page = await createWorker().fetch(
    new Request(`${origin}/promote-approval?id=${approval.id}`),
    bindings,
  );
  expect(page.status).toBe(200);
  expect(page.headers.get("Content-Type")).toContain("text/html");
});

test("CONTROL D10 an unknown promote state is refused without writes", async () => {
  const f = guardFixture(ownerEnv);
  using _db = f.db;
  await activated(f);
  const browser = ports();
  const client = clientOf(f, browser);
  const token = await issued(f);
  await requestedApproval(f, token.token);
  await expectRefused(
    f,
    () =>
      client.fetch(
        callbackRequest(
          `${promoteStatePrefix}${browserValue()}`,
          cookiePair(browserValue()),
        ),
      ),
    401,
    "AUTH_INVALID",
  );
});
