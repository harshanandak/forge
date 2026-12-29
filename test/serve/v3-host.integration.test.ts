import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "bun:test";
import type { SqlDatabase } from "../../src/ports/store.ts";
import type { DeviceTokenIssuer } from "../../src/serve/tokens.ts";
import { head, merge } from "../cloud/merge-evidence.fixture.ts";
import { makeDatabase, makeOpener, type TestDatabase } from "./support.ts";

const { ForgeFailure } = (await import(
  new URL("../../dist/src/contract/failure.js", import.meta.url).href
)) as typeof import("../../src/contract/failure.ts");
const { localDeviceTokenIssuer } = (await import(
  new URL("../../dist/src/serve/tokens.js", import.meta.url).href
)) as typeof import("../../src/serve/tokens.ts");
const { ProjectStore } = (await import(
  new URL("../../dist/src/serve/project-store.js", import.meta.url).href
)) as typeof import("../../src/serve/project-store.ts");
const { Registry } = (await import(
  new URL("../../dist/src/serve/registry.js", import.meta.url).href
)) as typeof import("../../src/serve/registry.ts");
const { createServeServer } = (await import(
  new URL("../../dist/src/serve/server.js", import.meta.url).href
)) as typeof import("../../src/serve/server.ts");
const { createServeV3Host } = (await import(
  new URL("../../dist/src/assembly/serve/commands.js", import.meta.url).href
)) as typeof import("../../src/assembly/serve/commands.ts");
const { serveStorageFor } = (await import(
  new URL("../../dist/cloud/src/serve-bridge.js", import.meta.url).href
)) as typeof import("../../cloud/src/serve-bridge.ts");
const { approverOf } = (await import(
  new URL("../../dist/cloud/src/tokens.js", import.meta.url).href
)) as typeof import("../../cloud/src/tokens.ts");

interface Harness {
  readonly projects: InstanceType<typeof ProjectStore>;
  readonly url: string;
  readonly adminToken: string;
  readonly tokens: DeviceTokenIssuer;
  handlerCalls(): number;
  close(): Promise<void>;
}

async function harness(options?: {
  tokens?: DeviceTokenIssuer;
  testV3?: boolean;
  env?: unknown;
}): Promise<Harness> {
  const registry = new Registry(makeDatabase());
  const adminToken = registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  const opener = makeOpener();
  const projects = new ProjectStore(registry, "/data", opener.open, (db) =>
    (db as TestDatabase).close(),
  );
  const host = await createServeV3Host(
    options?.env === undefined ? {} : { env: options.env },
  );
  let calls = 0;
  const server = createServeServer({
    registry,
    projects,
    handler: async (call) => {
      calls += 1;
      return host.handler(call);
    },
    tokens: options?.tokens ?? host.tokens,
    ...(options?.testV3 === undefined ? {} : { testV3: options.testV3 }),
    closeRegistry: () => undefined,
  });
  const { port } = await server.listen(0);
  return {
    url: `http://127.0.0.1:${port}`,
    adminToken,
    projects,
    tokens: host.tokens,
    handlerCalls: () => calls,
    close: () => server.close(),
  };
}

const post = (
  url: string,
  path: string,
  init?: { token?: string; body?: unknown },
): Promise<Response> =>
  fetch(`${url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(init?.token === undefined
        ? {}
        : { authorization: `Bearer ${init.token}` }),
    },
    body: JSON.stringify(init?.body ?? {}),
  });

const adminDevice = async (
  h: Harness,
  device = "laptop",
  session = "s1",
  extra?: { approver?: string; ttlMs?: number },
): Promise<{ id: string; token: string }> => {
  const response = await post(h.url, "/p/proj/devices", {
    token: h.adminToken,
    body: {
      device,
      session,
      agent: "agent-1",
      harness: "test",
      ttlMs: extra?.ttlMs ?? 3_600_000,
      ...(extra?.approver === undefined ? {} : { approver: extra.approver }),
    },
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    ok: boolean;
    value: { id: string; token: string };
  };
  expect(body.ok).toBeTrue();
  return body.value;
};

const command = (
  h: Harness,
  token: string,
  body: Record<string, unknown>,
): Promise<Response> => post(h.url, "/p/proj/command", { token, body });

const createCall = (requestId: string): Record<string, unknown> => ({
  requestId,
  op: "issue.create",
  input: { title: "Bridge journey" },
  context: { actor: { kind: "agent", id: "agent-1" } },
});

const resultOf = async (
  response: Response,
): Promise<{ status: number; body: Record<string, unknown> }> => ({
  status: response.status,
  body: (await response.json()) as Record<string, unknown>,
});

test("v3 command journey creates, shows and claims an issue for a bridge device token", async () => {
  const h = await harness();
  try {
    const provision = await post(h.url, "/p/proj/provision", {
      token: h.adminToken,
      body: {},
    });
    expect(provision.status).toBe(200);
    const device = await adminDevice(h);
    const created = await resultOf(
      await command(h, device.token, createCall("v3-create-1")),
    );
    expect(created.status).toBe(200);
    const createdResult = created.body.result as { id: string };
    expect(createdResult.id).toMatch(/^proj-\d+$/);
    const shown = await resultOf(
      await command(h, device.token, {
        requestId: "v3-show-1",
        op: "issue.show",
        input: { id: createdResult.id },
        context: { actor: { kind: "agent", id: "agent-1" } },
      }),
    );
    expect(shown.status).toBe(200);
    expect((shown.body.result as { title: string }).title).toBe(
      "Bridge journey",
    );
    const claimed = await resultOf(
      await command(h, device.token, {
        requestId: "v3-claim-1",
        op: "issue.claim",
        input: { id: createdResult.id, ttlSeconds: 600 },
        context: {
          actor: { kind: "agent", id: "agent-1" },
          session: { id: "s1" },
        },
      }),
    );
    expect(claimed.status).toBe(200);
    expect((claimed.body.result as { generation: number }).generation).toBe(1);
  } finally {
    await h.close();
  }
}, 30_000);

test("a revoke between the two auth checks stops the v3 handler", async () => {
  const host = await createServeV3Host();
  let authorizeCalls = 0;
  const tokens: DeviceTokenIssuer = {
    issue: (db, seal, input, now) => host.tokens.issue(db, seal, input, now),
    revoke: (db, seal, id, now) => host.tokens.revoke(db, seal, id, now),
    wellFormed: (presented) => host.tokens.wellFormed(presented),
    async authorize(db, seal, presented, now) {
      authorizeCalls += 1;
      const identity = await host.tokens.authorize(db, seal, presented, now);
      if (authorizeCalls === 1)
        host.tokens.revoke(db, seal, identity.tokenId, now);
      return identity;
    },
  };
  const h = await harness({ tokens });
  try {
    const device = await adminDevice(h);
    const before = h.handlerCalls();
    const response = await command(h, device.token, createCall("v3-revoked-1"));
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("AUTH_REVOKED");
    expect(h.handlerCalls()).toBe(before);
    expect(authorizeCalls).toBe(2);
  } finally {
    await h.close();
  }
}, 30_000);

test("local and v3 tokens reveal revocation or expiry only with the right secret", async () => {
  for (const issuer of [localDeviceTokenIssuer, undefined]) {
    const h = await harness(issuer ? { tokens: issuer } : {});
    try {
      const tokens = issuer ?? h.tokens;
      const { db, seal } = await h.projects.open("proj");
      const probe = async (project: string, token: string) => {
        const response = await post(h.url, `/p/${project}/command`, { token });
        const headers = new Headers(response.headers);
        headers.delete("date");
        return {
          status: response.status,
          headers: Object.fromEntries(headers),
          body: await response.text(),
        };
      };
      const unknown = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;
      const refusal = await probe("proj", unknown);
      expect(refusal.status).toBe(401);
      expect(JSON.parse(refusal.body)).toMatchObject({
        error: { code: "AUTH_INVALID" },
      });
      for (const code of ["AUTH_REVOKED", "AUTH_EXPIRED"]) {
        const now = Date.now();
        const issued = await tokens.issue(
          db,
          seal,
          { device: "laptop", session: "s1", ttlMs: 60_000 },
          code === "AUTH_EXPIRED" ? now - 120_000 : now,
        );
        if (code === "AUTH_REVOKED") tokens.revoke(db, seal, issued.id, now);
        const matched = await probe("proj", issued.token);
        expect(matched.status).toBe(401);
        expect(JSON.parse(matched.body)).toMatchObject({ error: { code } });
        const wrong = issued.token.replace(/\.(.)/, (_, first: string) =>
          first === "A" ? ".B" : ".A",
        );
        expect(await probe("proj", wrong)).toEqual(refusal);
        expect(await probe("ghost", wrong)).toEqual(refusal);
        expect(await probe("ghost", issued.token)).toEqual(refusal);
      }
    } finally {
      await h.close();
    }
  }
}, 30_000);

test("revoked, expired, wrong-secret and malformed bridge tokens keep cloud parity codes", async () => {
  const h = await harness();
  try {
    const device = await adminDevice(h);
    const malformed = await command(h, "junk", createCall("v3-bad-1"));
    expect(malformed.status).toBe(403);
    expect(
      ((await malformed.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_FORBIDDEN");
    const [id, secret] = device.token.split(".") as [string, string];
    const wrong = `${secret.startsWith("A") ? "B" : "A"}${secret.slice(1)}`;
    const wrongSecret = await command(
      h,
      `${id}.${wrong}`,
      createCall("v3-bad-2"),
    );
    expect(wrongSecret.status).toBe(401);
    expect(
      ((await wrongSecret.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_INVALID");
    const revoked = await post(h.url, "/p/proj/revoke", {
      token: h.adminToken,
      body: { id: device.id },
    });
    expect(revoked.status).toBe(200);
    const afterRevoke = await command(h, device.token, createCall("v3-bad-3"));
    expect(afterRevoke.status).toBe(401);
    expect(
      ((await afterRevoke.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_REVOKED");
  } finally {
    await h.close();
  }
}, 30_000);

test("an expired bridge token refuses with AUTH_EXPIRED at the issuer", async () => {
  const db = makeDatabase();
  const tokens = (await createServeV3Host()).tokens;
  const seal = "A".repeat(43);
  const issued = await tokens.issue(
    db,
    seal,
    { device: "laptop", session: "s1", ttlMs: 1_000 },
    1_000,
  );
  let code = "";
  try {
    await tokens.authorize(db, seal, issued.token, 3_000);
  } catch (error) {
    code = error instanceof ForgeFailure ? error.error.code : "other";
  }
  expect(code).toBe("AUTH_EXPIRED");
}, 30_000);

test("lease routes bind the holder device and token session", async () => {
  const h = await harness();
  try {
    const device = await adminDevice(h);
    const holder = (sessionDevice: string, sessionId: string) => ({
      actor: { kind: "agent", id: "agent-1" },
      session: { id: sessionId, device: sessionDevice },
    });
    const wrongDevice = await post(h.url, "/p/proj/claim", {
      token: device.token,
      body: {
        subject: "raw-bind-1",
        holder: holder("other-device", "s1"),
        ttlMs: 600_000,
        requestId: "bind-1",
      },
    });
    expect(wrongDevice.status).toBe(403);
    expect(
      ((await wrongDevice.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_DEVICE_MISMATCH");
    const wrongSession = await post(h.url, "/p/proj/claim", {
      token: device.token,
      body: {
        subject: "raw-bind-1",
        holder: holder("laptop", "other-session"),
        ttlMs: 600_000,
        requestId: "bind-2",
      },
    });
    expect(wrongSession.status).toBe(403);
    expect(
      ((await wrongSession.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_DEVICE_MISMATCH");
    const claimed = await post(h.url, "/p/proj/claim", {
      token: device.token,
      body: {
        subject: "raw-bind-1",
        holder: holder("laptop", "s1"),
        ttlMs: 600_000,
        requestId: "bind-3",
      },
    });
    expect(claimed.status).toBe(200);
    const claimBody = (await claimed.json()) as {
      value: { generation: number };
    };
    expect(claimBody.value.generation).toBe(1);
    const held = await fetch(`${h.url}/p/proj/holder?subject=raw-bind-1`, {
      headers: { authorization: `Bearer ${device.token}` },
    });
    expect(held.status).toBe(200);
    const heldBody = (await held.json()) as {
      value: { generation: number } | null;
    };
    expect(heldBody.value?.generation).toBe(1);
    const renewed = await post(h.url, "/p/proj/renew", {
      token: device.token,
      body: {
        subject: "raw-bind-1",
        holder: holder("laptop", "s1"),
        generation: 1,
        ttlMs: 600_000,
        requestId: "bind-4",
      },
    });
    expect(renewed.status).toBe(200);
    const renewedBody = (await renewed.json()) as {
      value: { generation: number };
    };
    const released = await post(h.url, "/p/proj/release", {
      token: device.token,
      body: {
        subject: "raw-bind-1",
        holder: holder("laptop", "s1"),
        generation: renewedBody.value.generation,
        requestId: "bind-5",
      },
    });
    expect(released.status).toBe(200);
    const afterRelease = await fetch(
      `${h.url}/p/proj/holder?subject=raw-bind-1`,
      {
        headers: { authorization: `Bearer ${device.token}` },
      },
    );
    expect(afterRelease.status).toBe(200);
    const afterReleaseBody = (await afterRelease.json()) as {
      value: { releasedAt?: unknown } | null;
    };
    expect(
      afterReleaseBody.value === null ||
        typeof afterReleaseBody.value.releasedAt === "string",
    ).toBeTrue();
  } finally {
    await h.close();
  }
}, 30_000);

test("test-v3 routes answer only with the flag and then provision, checkpoint and list presence", async () => {
  const off = await harness();
  try {
    const device = await adminDevice(off);
    const response = await post(off.url, "/p/proj/test-v3", {
      token: off.adminToken,
      body: {},
    });
    expect(response.status).toBe(404);
    expect(device.token).toStartWith("fct_");
  } finally {
    await off.close();
  }
  const on = await harness({ testV3: true });
  try {
    const device = await adminDevice(on);
    const created = await resultOf(
      await command(on, device.token, createCall("v3-presence-1")),
    );
    expect(created.status).toBe(200);
    const presence = await fetch(`${on.url}/p/proj/test-v3/presence`, {
      headers: { authorization: `Bearer ${on.adminToken}` },
    });
    expect(presence.status).toBe(200);
    const presenceBody = (await presence.json()) as {
      value: { device: string; session: string; lastSeen: string }[];
    };
    expect(
      presenceBody.value.some(
        (entry) =>
          entry.device === "laptop" &&
          entry.session === "s1" &&
          typeof entry.lastSeen === "string",
      ),
    ).toBeTrue();
    const provisioned = await post(on.url, "/p/proj/test-v3", {
      token: on.adminToken,
      body: {},
    });
    expect(provisioned.status).toBe(200);
    const checkpoint = await post(on.url, "/p/proj/test-v3/checkpoint", {
      token: on.adminToken,
      body: {},
    });
    expect(checkpoint.status).toBe(200);
    const checkpointBody = (await checkpoint.json()) as {
      value: { coveredHead: number };
    };
    expect(checkpointBody.value.coveredHead).toBeGreaterThanOrEqual(1);
  } finally {
    await on.close();
  }
}, 30_000);

test("admin devices lists bridge tokens and revoke by approver clears them", async () => {
  const issuer = "https://issuer.example";
  const subject = "user_ApproverSurvivor";
  const approverB = await approverOf({ issuer, subject });
  const h = await harness({
    env: { CLERK_ISSUER: issuer, FORGE_OWNER_SUBJECT: subject },
  });
  try {
    const approverA = "a".repeat(64);
    const first = await adminDevice(h, "laptop", "s1", {
      approver: approverA,
    });
    const second = await adminDevice(h, "tablet", "s2", {
      approver: approverA,
    });
    const survivor = await adminDevice(h, "phone", "s3", {
      approver: approverB,
    });
    const listed = await fetch(`${h.url}/p/proj/devices`, {
      headers: { authorization: `Bearer ${h.adminToken}` },
    });
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as {
      value: {
        tokens: { id: string; device: string; approver: string | null }[];
      };
    };
    expect(listedBody.value.tokens.map((row) => row.id).sort()).toEqual(
      [first.id, second.id, survivor.id].sort(),
    );
    expect(
      listedBody.value.tokens.find((row) => row.id === first.id)?.approver,
    ).toBe(approverA);
    expect(
      listedBody.value.tokens.find((row) => row.id === survivor.id)?.approver,
    ).toBe(approverB);
    const badApprover = await post(h.url, "/p/proj/revoke", {
      token: h.adminToken,
      body: { approver: 123 },
    });
    expect(badApprover.status).toBe(400);
    const badApproverBody = (await badApprover.json()) as {
      error: { code: string; message: string };
    };
    expect(badApproverBody.error.code).toBe("INPUT_INVALID");
    expect(badApproverBody.error.message).toContain("approver");
    expect(badApproverBody.error.message).not.toContain("id must be");
    const revoked = await post(h.url, "/p/proj/revoke", {
      token: h.adminToken,
      body: { approver: approverA },
    });
    expect(revoked.status).toBe(200);
    const revokedBody = (await revoked.json()) as {
      ok: boolean;
      value: { revoked: string[] };
    };
    expect(revokedBody.ok).toBeTrue();
    expect(revokedBody.value.revoked).toEqual([first.id, second.id].sort());
    for (const [token, requestId] of [
      [first.token, "approver-revoked-1"],
      [second.token, "approver-revoked-2"],
    ] as const) {
      const refused = await resultOf(
        await command(h, token, createCall(requestId)),
      );
      expect(refused.status).toBe(401);
      expect((refused.body.error as { code: string }).code).toBe(
        "AUTH_REVOKED",
      );
    }
    const stillWorks = await resultOf(
      await command(h, survivor.token, createCall("approver-survivor-1")),
    );
    expect(stillWorks.status).toBe(200);
  } finally {
    await h.close();
  }
}, 30_000);

test("an expired bridge token refuses with AUTH_EXPIRED over HTTP", async () => {
  const h = await harness();
  try {
    const device = await adminDevice(h, "laptop", "s1", { ttlMs: 1_000 });
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_100));
    const refused = await resultOf(
      await command(h, device.token, createCall("v3-expired-http-1")),
    );
    expect(refused.status).toBe(401);
    expect((refused.body.error as { code: string }).code).toBe("AUTH_EXPIRED");
  } finally {
    await h.close();
  }
}, 30_000);

test("explicit null agent and harness are treated as absent when issuing a device token", async () => {
  const h = await harness();
  try {
    const issued = await post(h.url, "/p/proj/devices", {
      token: h.adminToken,
      body: {
        device: "laptop",
        session: "s1",
        agent: null,
        harness: null,
        ttlMs: 3_600_000,
      },
    });
    expect(issued.status).toBe(200);
    const issuedBody = (await issued.json()) as {
      value: { token: string };
    };
    const created = await resultOf(
      await command(h, issuedBody.value.token, createCall("v3-null-agent-1")),
    );
    expect(created.status).toBe(200);
  } finally {
    await h.close();
  }
}, 30_000);

test("admin device issuance rejects a ttlMs over 7 days and a malformed approver", async () => {
  const h = await harness();
  try {
    const overLong = await post(h.url, "/p/proj/devices", {
      token: h.adminToken,
      body: {
        device: "laptop",
        session: "s1",
        ttlMs: 7 * 24 * 60 * 60 * 1000 + 1,
      },
    });
    expect(overLong.status).toBe(400);
    const overLongBody = (await overLong.json()) as {
      error: { code: string; message: string };
    };
    expect(overLongBody.error.code).toBe("INPUT_INVALID");
    expect(overLongBody.error.message).toContain("ttlMs");
    const badApprover = await post(h.url, "/p/proj/devices", {
      token: h.adminToken,
      body: {
        device: "laptop",
        session: "s1",
        ttlMs: 3_600_000,
        approver: "not-64-lowercase-hex",
      },
    });
    expect(badApprover.status).toBe(400);
    const badApproverBody = (await badApprover.json()) as {
      error: { code: string; message: string };
    };
    expect(badApproverBody.error.code).toBe("INPUT_INVALID");
    expect(badApproverBody.error.message).toContain("approver");
  } finally {
    await h.close();
  }
}, 30_000);

test("a token revoked between close-proof preparation and close execution is refused", async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign"],
  );
  const keyBytes = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...keyBytes))}\n-----END PRIVATE KEY-----`;
  const mergePolicy = {
    project: "proj",
    repositoryId: 42,
    baseBranch: "main",
    version: "1",
    producer: {
      repositoryId: 42,
      appId: 15368,
      workflowId: 99,
      workflowPath: ".github/workflows/ci.yml",
      workflowDigest:
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    },
    requiredChecks: ["CI Gate"],
  };
  const env = {
    FORGE_CLOUD_PROJECT: "proj",
    GITHUB_REPOSITORY: "acme/forge",
    GITHUB_REPOSITORY_ID: "42",
    GITHUB_APP_ID: "11",
    GITHUB_APP_INSTALLATION_ID: "22",
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_MERGE_POLICY: JSON.stringify(mergePolicy),
  };
  const wrapperHost = await createServeV3Host({ env });
  let capturedDb: SqlDatabase | undefined;
  let capturedSeal = "";
  const tokens: DeviceTokenIssuer = {
    issue: (db, seal, input, now) =>
      wrapperHost.tokens.issue(db, seal, input, now),
    revoke: (db, seal, id, now) => wrapperHost.tokens.revoke(db, seal, id, now),
    wellFormed: (presented) => wrapperHost.tokens.wellFormed(presented),
    async authorize(db, seal, presented, now) {
      capturedDb = db;
      capturedSeal = seal;
      return await wrapperHost.tokens.authorize(db, seal, presented, now);
    },
  };
  const h = await harness({ tokens, env });
  const originalFetch = globalThis.fetch;
  try {
    const device = await adminDevice(h);
    const observer = await adminDevice(h, "phone", "s2");
    const created = await resultOf(
      await command(h, device.token, createCall("v3-close-proof-create-1")),
    );
    expect(created.status).toBe(200);
    const issueId = (created.body.result as { id: string }).id;
    const heldContext = {
      actor: { kind: "agent", id: "agent-1" },
      session: { id: "s1" },
      leaseGeneration: 1,
    };
    const claimed = await resultOf(
      await command(h, device.token, {
        requestId: "v3-close-proof-claim-1",
        op: "issue.claim",
        input: { id: issueId, ttlSeconds: 600 },
        context: {
          actor: { kind: "agent", id: "agent-1" },
          session: { id: "s1" },
        },
      }),
    );
    expect(claimed.status).toBe(200);
    const linked = await resultOf(
      await command(h, device.token, {
        requestId: "v3-close-proof-link-1",
        op: "issue.link",
        input: {
          id: issueId,
          relation: "delivers",
          url: "https://github.com/acme/forge/pull/490",
        },
        context: heldContext,
      }),
    );
    expect(linked.status).toBe(200);
    const stamp = new Date(Date.now() - 60_000).toISOString();
    let prReads = 0;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      const first = args[0];
      const url =
        typeof first === "string"
          ? first
          : first instanceof URL
            ? first.href
            : first.url;
      if (!url.includes("api.github.com")) return await originalFetch(...args);
      const path = new URL(url).pathname;
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify(value), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (path.endsWith("/access_tokens"))
        return json(
          {
            token: "fixture-token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            permissions: {
              actions: "read",
              checks: "read",
              contents: "read",
              metadata: "read",
              pull_requests: "read",
            },
            repository_selection: "selected",
            repositories: [{ id: 42 }],
          },
          201,
        );
      if (path.endsWith("/pulls/490")) {
        prReads += 1;
        if (prReads === 1) {
          if (capturedDb === undefined)
            throw new Error("authorize did not capture the project database");
          wrapperHost.tokens.revoke(
            capturedDb,
            capturedSeal,
            device.id,
            Date.now(),
          );
        }
        return json({
          number: 490,
          node_id: "PR_example",
          head: { sha: head },
          base: { repo: { id: 42 }, ref: "main" },
          state: "closed",
          merged: true,
          merged_at: stamp,
          merge_commit_sha: merge,
        });
      }
      if (path.endsWith("/git/ref/heads/main"))
        return json({
          ref: "refs/heads/main",
          object: { type: "commit", sha: merge },
        });
      if (path.includes("/compare/"))
        return json({
          base_commit: { sha: merge },
          merge_base_commit: { sha: merge },
          status: "identical",
          ahead_by: 0,
          behind_by: 0,
        });
      if (path.endsWith("/contents/.github/workflows/ci.yml"))
        return json({
          type: "file",
          path: ".github/workflows/ci.yml",
          encoding: "base64",
          content: "YWJj",
          size: 3,
        });
      const outcome = {
        head_sha: merge,
        name: "CI Gate",
        status: "completed",
        conclusion: "success",
        completed_at: stamp,
      };
      if (path.endsWith("check-suites/401"))
        return json({
          id: 401,
          head_sha: merge,
          repository: { id: 42 },
          app: { id: 15368 },
        });
      if (path.endsWith("check-suites/401/check-runs"))
        return json({
          total_count: 1,
          check_runs: [
            {
              ...outcome,
              id: 301,
              app: { id: 15368 },
              check_suite: { id: 401 },
            },
          ],
        });
      if (path.endsWith("/jobs"))
        return json({
          total_count: 1,
          jobs: [
            {
              ...outcome,
              id: 501,
              run_id: 201,
              run_attempt: 1,
              check_run_url:
                "https://api.github.com/repos/acme/forge/check-runs/301",
            },
          ],
        });
      const run = {
        id: 201,
        run_number: 10,
        run_attempt: 1,
        workflow_id: 99,
        path: ".github/workflows/ci.yml",
        repository: { id: 42 },
        head_sha: merge,
        check_suite_id: 401,
        status: "completed",
        conclusion: "success",
      };
      if (path.endsWith("/actions/workflows/99/runs"))
        return json({ total_count: 1, workflow_runs: [run] });
      if (path.endsWith("/attempts/1")) return json(run);
      throw new Error(`Unexpected GitHub path ${path}`);
    }) as typeof fetch;
    const refused = await resultOf(
      await command(h, device.token, {
        requestId: "v3-close-proof-close-1",
        op: "issue.close",
        input: { id: issueId, pr: 490 },
        context: heldContext,
      }),
    );
    expect(prReads).toBeGreaterThanOrEqual(1);
    expect(refused.status).toBe(401);
    expect((refused.body.error as { code: string }).code).toBe("AUTH_REVOKED");
    const shown = await resultOf(
      await command(h, observer.token, {
        requestId: "v3-close-proof-show-1",
        op: "issue.show",
        input: { id: issueId },
        context: { actor: { kind: "agent", id: "agent-1" } },
      }),
    );
    expect(shown.status).toBe(200);
    expect((shown.body.result as { status: string }).status).toBe("open");
  } finally {
    globalThis.fetch = originalFetch;
    await h.close();
  }
}, 30_000);

test("nested serve transactions roll back to a savepoint when the inner body throws", () => {
  const db = makeDatabase();
  try {
    db.exec("CREATE TABLE nested_probe (v TEXT)");
    db.run("INSERT INTO nested_probe VALUES ('before')");
    db.transaction(() => {
      db.run("INSERT INTO nested_probe VALUES ('outer')");
      expect(() =>
        db.transaction(() => {
          db.run("INSERT INTO nested_probe VALUES ('inner')");
          throw new Error("inner boom");
        }),
      ).toThrow("inner boom");
      db.run("INSERT INTO nested_probe VALUES ('after')");
    });
    expect(
      db.all("SELECT v FROM nested_probe ORDER BY rowid").map((row) => row.v),
    ).toEqual(["before", "outer", "after"]);
  } finally {
    db.close();
  }
}, 30_000);

test("issuance, raw lease claim and revoke of the lease holder run their nested transactions", async () => {
  const h = await harness();
  try {
    const first = await adminDevice(h, "laptop", "s1");
    const second = await adminDevice(h, "tablet", "s2");
    const holder = {
      actor: { kind: "agent", id: "agent-1" },
      session: { id: "s2", device: "tablet" },
    };
    const claimed = await post(h.url, "/p/proj/claim", {
      token: second.token,
      body: {
        subject: "nested-revoke-1",
        holder,
        ttlMs: 600_000,
        requestId: "nested-claim-1",
      },
    });
    expect(claimed.status).toBe(200);
    const revoked = await post(h.url, "/p/proj/revoke", {
      token: h.adminToken,
      body: { id: second.id },
    });
    expect(revoked.status).toBe(200);
    const held = await fetch(`${h.url}/p/proj/holder?subject=nested-revoke-1`, {
      headers: { authorization: `Bearer ${first.token}` },
    });
    expect(held.status).toBe(200);
    const heldBody = (await held.json()) as {
      value: { releasedAt?: unknown } | null;
    };
    expect(
      heldBody.value === null || typeof heldBody.value.releasedAt === "string",
    ).toBeTrue();
    const afterRevoke = await command(
      h,
      second.token,
      createCall("v3-nested-revoked-1"),
    );
    expect(afterRevoke.status).toBe(401);
  } finally {
    await h.close();
  }
}, 30_000);

test("an unknown well-formed token is AUTH_INVALID when the host installs the subtle compare itself", async () => {
  const subtle = crypto.subtle as unknown as {
    timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean;
  };
  const saved = subtle.timingSafeEqual;
  delete subtle.timingSafeEqual;
  let h: Awaited<ReturnType<typeof harness>> | undefined;
  try {
    h = await harness();
    const unknown = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;
    const refused = await command(h, unknown, createCall("v3-unknown-1"));
    expect(refused.status).toBe(401);
    expect(
      ((await refused.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_INVALID");
    const device = await adminDevice(h);
    const created = await resultOf(
      await command(h, device.token, createCall("v3-unknown-2")),
    );
    expect(created.status).toBe(200);
  } finally {
    if (saved !== undefined) subtle.timingSafeEqual = saved;
    await h?.close();
  }
}, 30_000);

test("bridge issuance and authorization convert bigint reads and reject unsafe integers", async () => {
  const raw = new DatabaseSync(":memory:");
  const prepare = (sql: string) => {
    const statement = raw.prepare(sql);
    (
      statement as unknown as {
        setReadBigInts?: (value: boolean) => void;
      }
    ).setReadBigInts?.(true);
    return statement;
  };
  const db: SqlDatabase = {
    exec: (sql) => raw.exec(sql),
    run: (sql, params = []) => {
      const statement = prepare(sql);
      try {
        const result = statement.run(...params);
        return {
          changes: Number(result.changes),
          lastInsertRowid: result.lastInsertRowid,
        };
      } finally {
        (statement as unknown as { finalize?: () => void }).finalize?.();
      }
    },
    get: (sql, params = []) => {
      const statement = prepare(sql);
      try {
        return statement.get(...params) ?? undefined;
      } finally {
        (statement as unknown as { finalize?: () => void }).finalize?.();
      }
    },
    all: (sql, params = []) => {
      const statement = prepare(sql);
      try {
        return statement.all(...params);
      } finally {
        (statement as unknown as { finalize?: () => void }).finalize?.();
      }
    },
    transaction: (body) => {
      raw.exec("BEGIN IMMEDIATE");
      try {
        const result = body();
        raw.exec("COMMIT");
        return result;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
  };
  try {
    const tokens = (await createServeV3Host()).tokens;
    const seal = "B".repeat(43);
    const issued = await tokens.issue(
      db,
      seal,
      { device: "laptop", session: "s1", ttlMs: 3_600_000 },
      1_000,
    );
    const identity = await tokens.authorize(db, seal, issued.token, 2_000);
    expect(identity.device).toBe("laptop");
    raw.exec("UPDATE cloud_v3_tokens SET expires_at=9223372036854775807");
    let code = "";
    try {
      await tokens.authorize(db, seal, issued.token, 2_000);
    } catch (error) {
      code = error instanceof ForgeFailure ? error.error.code : "other";
    }
    expect(code).toBe("UNAVAILABLE");
  } finally {
    raw.close();
  }
}, 30_000);

const fileDatabase = (
  path: string,
): { readonly db: SqlDatabase; close(): void } => {
  const raw = new DatabaseSync(path);
  const prepare = (sql: string) => {
    const statement = raw.prepare(sql);
    (
      statement as unknown as {
        setReadBigInts?: (value: boolean) => void;
      }
    ).setReadBigInts?.(true);
    return statement;
  };
  const db: SqlDatabase = {
    exec: (sql) => raw.exec(sql),
    run: (sql, params = []) => {
      const statement = prepare(sql);
      try {
        const result = statement.run(...params);
        return {
          changes: Number(result.changes),
          lastInsertRowid: result.lastInsertRowid,
        };
      } finally {
        (statement as unknown as { finalize?: () => void }).finalize?.();
      }
    },
    get: (sql, params = []) => {
      const statement = prepare(sql);
      try {
        return statement.get(...params) ?? undefined;
      } finally {
        (statement as unknown as { finalize?: () => void }).finalize?.();
      }
    },
    all: (sql, params = []) => {
      const statement = prepare(sql);
      try {
        return statement.all(...params);
      } finally {
        (statement as unknown as { finalize?: () => void }).finalize?.();
      }
    },
    prepare: (sql, params = []) => {
      const statement = prepare(sql);
      const columnCount =
        (
          statement as unknown as {
            columns?: () => readonly unknown[];
            columnNames?: readonly string[];
          }
        ).columns?.().length ??
        (statement as unknown as { columnNames?: readonly string[] })
          .columnNames?.length ??
        0;
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        (statement as unknown as { finalize?: () => void }).finalize?.();
      };
      return {
        columnCount,
        all: () => {
          try {
            return statement.all(...params);
          } finally {
            finish();
          }
        },
        run: () => {
          try {
            const result = statement.run(...params);
            return {
              changes: Number(result.changes),
              lastInsertRowid: result.lastInsertRowid,
            };
          } finally {
            finish();
          }
        },
      };
    },
    transaction: (body) => {
      raw.exec("BEGIN IMMEDIATE");
      try {
        const result = body();
        raw.exec("COMMIT");
        return result;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { db, close: () => raw.close() };
};

test("serve storage exec writes without toArray, kv survives restart and rolls back with its transaction", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-storage-"));
  const path = join(root, "proj.sqlite");
  try {
    const first = fileDatabase(path);
    const storage = serveStorageFor(first.db);
    storage.sql.exec("CREATE TABLE probe (v TEXT)");
    storage.sql.exec("INSERT INTO probe VALUES (?)", "kept");
    expect(first.db.all("SELECT v FROM probe")).toEqual([{ v: "kept" }]);
    await storage.put("maintenance", { attempts: 2 });
    expect(await storage.get("maintenance")).toEqual({ attempts: 2 });
    expect(() =>
      first.db.transaction(() => {
        storage.sql.exec("INSERT INTO probe VALUES ('lost')");
        void storage.put("maintenance", { attempts: 99 });
        void storage.put("rolled-back", { attempts: 1 });
        throw new Error("storage boom");
      }),
    ).toThrow("storage boom");
    expect(
      first.db.all("SELECT v FROM probe ORDER BY rowid").map((row) => row.v),
    ).toEqual(["kept"]);
    expect(await storage.get("maintenance")).toEqual({ attempts: 2 });
    expect(await storage.get("rolled-back")).toBeUndefined();
    first.close();
    const second = fileDatabase(path);
    const restarted = serveStorageFor(second.db);
    expect(await restarted.get("maintenance")).toEqual({ attempts: 2 });
    expect(
      second.db.all("SELECT v FROM probe ORDER BY rowid").map((row) => row.v),
    ).toEqual(["kept"]);
    second.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("serve storage exec collects rows by column count for semicolon strings, leading comments and returning", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-storage-rows-"));
  const path = join(root, "proj.sqlite");
  try {
    const opened = fileDatabase(path);
    const storage = serveStorageFor(opened.db);
    storage.sql.exec("CREATE TABLE probe (v TEXT)");
    storage.sql.exec("INSERT INTO probe VALUES (?)", "a; b");
    storage.sql.exec("INSERT INTO probe VALUES (?)", "plain");
    expect(
      storage.sql
        .exec("SELECT v FROM probe WHERE v='a; b'")
        .toArray()
        .map((row) => row.v),
    ).toEqual(["a; b"]);
    expect(
      storage.sql
        .exec("-- probe rows\nSELECT v FROM probe ORDER BY rowid")
        .toArray()
        .map((row) => row.v),
    ).toEqual(["a; b", "plain"]);
    expect(
      storage.sql
        .exec("INSERT INTO probe VALUES ('c; d') RETURNING v")
        .toArray()
        .map((row) => row.v),
    ).toEqual(["c; d"]);
    expect(
      storage.sql
        .exec("SELECT v FROM probe WHERE v=?", "a; b")
        .toArray()
        .map((row) => row.v),
    ).toEqual(["a; b"]);
    expect(storage.sql.exec("SELECT v FROM probe WHERE 0").toArray()).toEqual(
      [],
    );
    opened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("serve storage exec runs a multi-statement string atomically in a savepoint", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-storage-multi-"));
  const path = join(root, "proj.sqlite");
  try {
    const opened = fileDatabase(path);
    const storage = serveStorageFor(opened.db);
    storage.sql.exec("CREATE TABLE probe (v TEXT)");
    expect(() =>
      storage.sql.exec(
        "INSERT INTO probe VALUES ('one'); INSERT INTO missing VALUES ('two')",
      ),
    ).toThrow();
    expect(opened.db.all("SELECT v FROM probe")).toEqual([]);
    storage.sql.exec(
      "INSERT INTO probe VALUES ('a'); INSERT INTO probe VALUES ('b');",
    );
    expect(
      opened.db.all("SELECT v FROM probe ORDER BY rowid").map((row) => row.v),
    ).toEqual(["a", "b"]);
    opened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("serve storage exec rethrows a failed prepare instead of retrying the statement", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-storage-prepare-"));
  const path = join(root, "proj.sqlite");
  try {
    const opened = fileDatabase(path);
    opened.db.exec("CREATE TABLE probe (v TEXT)");
    const failing: SqlDatabase = {
      ...opened.db,
      prepare: () => {
        throw new Error("prepare boom");
      },
    };
    const storage = serveStorageFor(failing);
    expect(() =>
      storage.sql.exec("INSERT INTO probe VALUES ('kept-out')"),
    ).toThrow("prepare boom");
    expect(opened.db.all("SELECT v FROM probe")).toEqual([]);
    opened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("serve storage put rejects non-JSON values without a synchronous throw and keeps JSON round trips", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-storage-json-"));
  const path = join(root, "proj.sqlite");
  try {
    const opened = fileDatabase(path);
    const storage = serveStorageFor(opened.db);
    await storage.put("kept", { attempts: 2 });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const unsupported: unknown[] = [
      1n,
      circular,
      new Date(),
      new Uint8Array([1]),
      Number.NaN,
      Number.POSITIVE_INFINITY,
      () => 1,
      Symbol("value"),
      { nested: 1n },
      [undefined],
    ];
    for (const value of unsupported) {
      let pending: Promise<void> | undefined;
      let threwSynchronously = false;
      try {
        pending = storage.put("kept", value);
      } catch {
        threwSynchronously = true;
      }
      expect(threwSynchronously).toBeFalse();
      if (pending === undefined) throw new Error("put returned no promise");
      const settled = await pending.then(
        () => "resolved",
        () => "rejected",
      );
      expect(settled).toBe("rejected");
    }
    expect(await storage.get("kept")).toEqual({ attempts: 2 });
    await storage.put("json", {
      list: [1, "x", null, true],
      nested: { count: 2 },
    });
    expect(await storage.get("json")).toEqual({
      list: [1, "x", null, true],
      nested: { count: 2 },
    });
    await storage.put("json", undefined);
    expect(await storage.get("json")).toBeUndefined();
    opened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("serve hold freezes ordinary writes but allows lease release until release restores writes", async () => {
  const h = await harness();
  try {
    expect(
      (
        await post(h.url, "/p/proj/provision", {
          token: h.adminToken,
          body: {},
        })
      ).status,
    ).toBe(200);
    const device = await adminDevice(h);
    const leaseHolder = {
      actor: { kind: "agent", id: "agent-1" },
      session: { id: "s1" },
    };
    const leaseBody = {
      subject: "issue:serve-hold-1",
      holder: leaseHolder,
    };
    expect(
      (
        await post(h.url, "/p/proj/claim", {
          token: device.token,
          body: {
            requestId: "serve-hold-claim",
            ...leaseBody,
            ttlMs: 600_000,
          },
        })
      ).status,
    ).toBe(200);
    const hold = (action: "hold" | "release") =>
      post(h.url, "/p/proj/hold", { token: h.adminToken, body: { action } });
    for (let i = 0; i < 2; i++) {
      const reply = await resultOf(await hold("hold"));
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({ ok: true, value: { held: true } });
    }
    const refused = await resultOf(
      await command(h, device.token, createCall("serve-held-write")),
    );
    expect(refused.status).toBe(409);
    expect((refused.body.error as { message?: string }).message).toBe(
      "The project is held for migration",
    );
    expect(
      (
        await post(h.url, "/p/proj/release", {
          token: device.token,
          body: {
            requestId: "serve-hold-release",
            ...leaseBody,
            generation: 1,
          },
        })
      ).status,
    ).toBe(200);
    expect(
      (await command(h, device.token, createCall("serve-still-held"))).status,
    ).toBe(409);
    for (let i = 0; i < 2; i++) {
      const reply = await resultOf(await hold("release"));
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({ ok: true, value: { held: false } });
    }
    expect(
      (await command(h, device.token, createCall("serve-write-restored")))
        .status,
    ).toBe(200);
  } finally {
    await h.close();
  }
}, 30_000);

test("serve hold is admin-only and validates the exact action body", async () => {
  const h = await harness();
  try {
    expect(
      (
        await post(h.url, "/p/proj/provision", {
          token: h.adminToken,
          body: {},
        })
      ).status,
    ).toBe(200);
    const device = await adminDevice(h);
    const show = (token?: string) =>
      fetch(`${h.url}/p/proj/hold`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    expect((await show()).status).toBe(401);
    expect((await show(device.token)).status).toBe(401);
    expect((await show(h.adminToken)).status).toBe(200);
    const refusedDevice = await post(h.url, "/p/proj/hold", {
      token: device.token,
      body: { action: "hold" },
    });
    expect(refusedDevice.status).toBe(401);
    for (const body of [
      {},
      { action: "stop" },
      { action: "hold", extra: true },
    ]) {
      const invalid = await resultOf(
        await post(h.url, "/p/proj/hold", { token: h.adminToken, body }),
      );
      expect(invalid.status).toBe(400);
      expect((invalid.body.error as { code?: string }).code).toBe(
        "INPUT_INVALID",
      );
    }
  } finally {
    await h.close();
  }
}, 30_000);

test("serve accepts a MiB of comment history across checkpoints", async () => {
  const h = await harness();
  try {
    expect(
      (await post(h.url, "/p/proj/provision", { token: h.adminToken })).status,
    ).toBe(200);
    const { token } = await adminDevice(h);
    const created = await resultOf(
      await command(h, token, createCall("history-create")),
    );
    expect(created.status).toBe(200);
    const { id } = created.body.result as { id: string };
    for (let index = 0; index < 64; index++) {
      const reply = await resultOf(
        await command(h, token, {
          ...createCall("history-" + index),
          op: "issue.comment",
          input: { id, body: String(index).padEnd(16384, "x") },
        }),
      );
      expect(
        reply.status,
        JSON.stringify({ index, error: reply.body.error }),
      ).toBe(200);
    }
  } finally {
    await h.close();
  }
}, 30000);

test("serve recovers from a full history tail on a refused write, never on a read", async () => {
  const h = await harness();
  try {
    expect(
      (await post(h.url, "/p/proj/provision", { token: h.adminToken })).status,
    ).toBe(200);
    const { token } = await adminDevice(h);
    const created = await resultOf(
      await command(h, token, createCall("tail-create")),
    );
    const { id } = created.body.result as { id: string };
    const { db } = await h.projects.open("proj");
    const storage = serveStorageFor(db);
    const claimed = await post(h.url, "/p/proj/claim", {
      token,
      body: {
        subject: "issue:work-1",
        holder: {
          actor: { kind: "agent", id: "agent-1" },
          session: { id: "s1", device: "laptop" },
        },
        ttlMs: 600_000,
        requestId: "tail-claim",
      },
    });
    expect(claimed.status).toBe(200);
    let revision = 1;
    const update = async () => {
      const reply = await resultOf(
        await command(h, token, {
          ...createCall(`tail-${crypto.randomUUID()}`),
          op: "issue.update",
          input: {
            id,
            expectRevision: revision,
            body: String(revision).padEnd(16_384, "x"),
          },
          context: {
            actor: { kind: "agent", id: "agent-1" },
            session: { id: "s1" },
            leaseGeneration: 1,
          },
        }),
      );
      if (reply.status === 200) revision++;
      return reply;
    };
    const covered = () =>
      (
        JSON.parse(String(db.get("SELECT body FROM cloud_v3_root")?.body)) as {
          coveredHead: number;
        }
      ).coveredHead;
    await storage.put("v3.maintenance", {
      checkpoint: { attempts: 1, until: Date.now() + 3_600_000 },
    });
    let last = await update();
    for (let index = 0; last.status === 200 && index < 100; index++)
      last = await update();
    expect(last.body.error).toMatchObject({ code: "STORAGE_LIMIT_EXCEEDED" });

    await storage.delete("v3.maintenance");
    const before = covered();
    const shown = await command(h, token, {
      ...createCall("tail-show"),
      op: "issue.show",
      input: { id },
    });
    expect(shown.status).toBe(200);
    expect(covered()).toBe(before);
    expect((await update()).status).not.toBe(200);
    expect(covered()).not.toBe(before);
    expect((await update()).status).toBe(200);
  } finally {
    await h.close();
  }
}, 30_000);

for (const enabled of [true, false])
  test(`self-hosted reopen with switch enabled=${enabled}`, async () => {
    const h = await harness({ env: enabled ? { FORGE_HOME_REOPEN: "1" } : {} });
    try {
      expect(
        (
          await post(h.url, "/p/proj/provision", {
            token: h.adminToken,
            body: {},
          })
        ).status,
      ).toBe(200);
      const { token } = await adminDevice(h);
      const context = {
        actor: { kind: "agent", id: "agent-1" },
        session: { id: "s1" },
      };
      const held = { ...context, leaseGeneration: 1 };
      const id = "proj-1";
      for (const call of [
        createCall("create"),
        {
          op: "issue.claim",
          requestId: "claim",
          input: { id, ttlSeconds: 60 },
          context,
        },
        {
          op: "issue.close",
          requestId: "close",
          input: { id, withoutReceipt: "manual" },
          context: held,
        },
        {
          op: "issue.release",
          requestId: "release",
          input: { id },
          context: held,
        },
      ])
        expect((await command(h, token, call)).status).toBe(200);
      const reply = await resultOf(
        await command(h, token, {
          op: "issue.claim",
          requestId: "reopen",
          input: { id, ttlSeconds: 60, reopen: "mistake" },
          context,
        }),
      );
      if (enabled)
        expect(reply.body).toMatchObject({ result: { id, generation: 2 } });
      else expect(JSON.stringify(reply.body)).toContain("switched off");
    } finally {
      await h.close();
    }
  }, 30000);
