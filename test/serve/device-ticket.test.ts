import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approve,
  cancelTicket,
  TICKET_PREFIX,
} from "../../cloud/src/serve-approvals.ts";
import {
  createV3Host,
  handleDeviceRequest,
  issueDeviceTicket,
  prepareServeToken,
} from "../../cloud/src/serve-bridge.ts";
import {
  deviceLoginMessage,
  deviceTicketMessage,
  redeemDevice,
  requestDevice,
} from "../../cloud/src/serve-device-requests.ts";
import { V3_TOKENS } from "../../cloud/src/v3-store.ts";
import { isPrivateOriginHost } from "../../src/adapters/http/origin.ts";
import { openDatabaseAt } from "../../src/assembly/serve/commands.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { ProjectStore } from "../../src/serve/project-store.ts";
import { Registry } from "../../src/serve/registry.ts";
import { createServeServer } from "../../src/serve/server.ts";
import { freePort, makeDatabase } from "./support.ts";

type Db = SqlDatabase & { close(): void };
const project = "proj";
const minute = 60_000;
const day = 24 * 60 * minute;
const refused = {
  name: "ForgeFailure",
  message: "INPUT_INVALID: Device request unavailable",
  error: {
    code: "INPUT_INVALID",
    message: "Device request unavailable",
    retry: "never",
  },
};
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "device-ticket-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const filePath = () => {
  const path = join(tempDir(), "db.sqlite");
  writeFileSync(path, "");
  return path;
};
const openFile = async (path: string) => {
  const db = await openDatabaseAt(path);
  cleanup.push(() => db.close());
  return db;
};
const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: String(publicKey.export({ format: "jwk" }).x),
    privateKey,
  };
};
const ticketProof = (
  ticket: { id: string; secret: string },
  by: { publicKey: string; privateKey: KeyObject },
  on = project,
) => ({
  id: ticket.id,
  secret: ticket.secret,
  publicKey: by.publicKey,
  signature: sign(
    null,
    deviceTicketMessage(on, ticket.id, by.publicKey),
    by.privateKey,
  ).toString("base64url"),
});
const failure = async (action: () => unknown) => {
  try {
    await action();
  } catch (error) {
    const { name, message } = error as Error;
    return { name, message, error: (error as { error?: unknown }).error };
  }
  throw Error("Expected a refusal");
};
const shaBytes = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const approvalsOf = (db: Db) =>
  JSON.parse(String(db.get("SELECT data FROM serve_approvals")?.data)) as [
    string,
    Record<string, unknown>,
  ][];
const entryOf = (db: Db, id: string) =>
  approvalsOf(db).find(([key]) => key === id)?.[1];
const tokenCount = (db: Db) =>
  db.get("SELECT 1 AS n FROM sqlite_schema WHERE name=?", [V3_TOKENS])
    ? Number(db.get(`SELECT count(*) AS n FROM ${V3_TOKENS}`)?.n)
    : 0;

async function startLocalServer(selected = project) {
  const dataDir = tempDir();
  const metaPath = join(dataDir, "serve-meta.sqlite");
  writeFileSync(metaPath, "");
  const metaDb = await openFile(metaPath);
  const registry = new Registry(metaDb);
  registry.init();
  const projPath = join(dataDir, `${selected}.sqlite`);
  writeFileSync(projPath, "");
  registry.register(selected, projPath, Date.now());
  const host = createV3Host();
  const stores = new ProjectStore(
    registry,
    dataDir,
    async (path) => openDatabaseAt(path),
    (db) => {
      (db as Db).close();
    },
  );
  const server = createServeServer({
    registry,
    projects: stores,
    handler: host.handler,
    tokens: host.tokens,
    deviceRequests: {
      project: selected,
      isPrivateOriginHost,
      handle: handleDeviceRequest,
    },
  });
  const port = await freePort();
  await server.listen(port, "127.0.0.1");
  cleanup.push(async () => {
    await server.close();
    await host.close();
  });
  const base = `http://127.0.0.1:${port}`;
  const send = async (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, text: await response.text() };
  };
  const openProject = async () => stores.open(selected);
  return { send, openProject, host, base };
}

test("join ticket stores only secret hash, enforces max 10 minutes, and binds lease to VM key", async () => {
  const db = makeDatabase();
  cleanup.push(() => db.close());
  const seal = randomBytes(32).toString("hex");
  const now = Date.now() - 10 * day;
  expect(
    await failure(() =>
      issueDeviceTicket(
        db,
        seal,
        project,
        { device: "vm-1", ttlMs: 10 * minute + 1 },
        now,
      ),
    ),
  ).toMatchObject({ error: { code: "INPUT_INVALID" } });
  const ticket = issueDeviceTicket(db, seal, project, { device: "vm-1" }, now);
  expect(ticket.expiresAt).toBe(now + 10 * minute);
  const stored = entryOf(db, ticket.id)!;
  expect(stored.fingerprint).toBe(
    TICKET_PREFIX + shaBytes(Buffer.from(ticket.secret)),
  );
  expect(JSON.stringify(stored)).not.toContain(ticket.secret);
  expect(stored.agent).toBe("worker");
  expect(stored.harness).toBe("worker");
  expect(stored.ttlMs).toBe(7 * day);
  const vm = newKey();
  const issued = await redeemDevice(
    db,
    seal,
    project,
    ticketProof(ticket, vm),
    now + 1000,
    () => prepareServeToken(db, seal),
  );
  const after = entryOf(db, ticket.id)!;
  expect(after.fingerprint).toBe(
    shaBytes(Buffer.from(vm.publicKey, "base64url")),
  );
  expect(after.fingerprint).not.toContain(TICKET_PREFIX);
  expect(JSON.stringify(after)).not.toContain(ticket.secret);
  const renewal = db.get("SELECT body FROM serve_renewals WHERE id=?", [
    issued.id,
  ]);
  expect(JSON.parse(String(renewal?.body))).toMatchObject({
    publicKey: vm.publicKey,
  });
}, 10_000);

test("concurrent redeems across two SQLite connections yield exactly one lease", async () => {
  const path = filePath();
  const first = await openFile(path);
  const second = await openFile(path);
  const seal = randomBytes(32).toString("hex");
  const now = Date.now() - day;
  const ticket = issueDeviceTicket(
    first,
    seal,
    project,
    { device: "vm-race" },
    now,
  );
  const proofA = ticketProof(ticket, newKey());
  const proofB = ticketProof(ticket, newKey());
  const results = await Promise.allSettled([
    redeemDevice(first, seal, project, proofA, now + 1, () =>
      prepareServeToken(first, seal),
    ),
    redeemDevice(second, seal, project, proofB, now + 1, () =>
      prepareServeToken(second, seal),
    ),
  ]);
  expect(results.map(({ status }) => status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect(tokenCount(first)).toBe(1);
}, 10_000);

test("expired, cancelled, unknown, wrong-project, wrong-secret, changed-key, and cross-format redeems share the same refusal", async () => {
  const db = makeDatabase();
  cleanup.push(() => db.close());
  const seal = randomBytes(32).toString("hex");
  const now = Date.now() - day;
  const vm1 = newKey();
  const vm2 = newKey();
  const cancelled = issueDeviceTicket(
    db,
    seal,
    project,
    { device: "vm-c" },
    now,
  );
  cancelTicket(db, seal, cancelled.id, now + 1);
  const used = issueDeviceTicket(db, seal, project, { device: "vm-u" }, now);
  await redeemDevice(db, seal, project, ticketProof(used, vm1), now + 1, () =>
    prepareServeToken(db, seal),
  );
  const ready = issueDeviceTicket(db, seal, project, { device: "vm-r" }, now);
  const normal = requestDevice(
    db,
    seal,
    project,
    {
      publicKey: vm1.publicKey,
      device: "phone",
      name: "Phone",
      requester: "owner",
      session: "s1",
      ttlMs: minute,
    },
    now,
  );
  approve(db, seal, normal.id, normal.fingerprint, now + 1);
  const cases: Record<string, () => Promise<unknown>> = {
    unknown: () =>
      redeemDevice(
        db,
        seal,
        project,
        ticketProof(
          {
            id: randomBytes(32).toString("base64url"),
            secret: randomBytes(32).toString("base64url"),
          },
          vm1,
        ),
        now + 1,
        () => prepareServeToken(db, seal),
      ),
    expired: () =>
      redeemDevice(
        db,
        seal,
        project,
        ticketProof(ready, vm1),
        now + 10 * minute,
        () => prepareServeToken(db, seal),
      ),
    cancelled: () =>
      redeemDevice(
        db,
        seal,
        project,
        ticketProof(cancelled, vm1),
        now + 2,
        () => prepareServeToken(db, seal),
      ),
    used: () =>
      redeemDevice(db, seal, project, ticketProof(used, vm2), now + 2, () =>
        prepareServeToken(db, seal),
      ),
    "wrong project": () =>
      redeemDevice(
        db,
        seal,
        "other",
        ticketProof(ready, vm1, "other"),
        now + 2,
        () => prepareServeToken(db, seal),
      ),
    "wrong secret": () =>
      redeemDevice(
        db,
        seal,
        project,
        ticketProof(
          { id: ready.id, secret: randomBytes(32).toString("base64url") },
          vm1,
        ),
        now + 2,
        () => prepareServeToken(db, seal),
      ),
    "changed public key after signing": () =>
      redeemDevice(
        db,
        seal,
        project,
        { ...ticketProof(ready, vm1), publicKey: vm2.publicKey },
        now + 2,
        () => prepareServeToken(db, seal),
      ),
    "ticket redeemed as 3-field request": () =>
      redeemDevice(
        db,
        seal,
        project,
        {
          id: ready.id,
          publicKey: vm1.publicKey,
          signature: ticketProof(ready, vm1).signature,
        },
        now + 2,
        () => prepareServeToken(db, seal),
      ),
    "normal request redeemed as 4-field ticket": () =>
      redeemDevice(
        db,
        seal,
        project,
        ticketProof(
          { id: normal.id, secret: randomBytes(32).toString("base64url") },
          vm1,
        ),
        now + 2,
        () => prepareServeToken(db, seal),
      ),
  };
  for (const [name, attempt] of Object.entries(cases))
    expect([name, await failure(attempt)]).toEqual([name, refused]);
  expect(tokenCount(db)).toBe(1);
}, 10_000);

test("local HTTP join works without a terminal, refuses reuse, revokes immediately, and never logs the ticket", async () => {
  const srv = await startLocalServer(project);
  const { db, seal } = await srv.openProject();
  const logs = spyOn(console, "error").mockImplementation(() => {});
  const audit = spyOn(console, "log").mockImplementation(() => {});
  try {
    const ticket = issueDeviceTicket(
      db,
      seal,
      project,
      { device: "headless-vm" },
      Date.now(),
    );
    const vm1 = newKey();
    const vm2 = newKey();
    const unknown = await srv.send("/unknown", {});
    const [a, b] = (
      await Promise.all([
        srv.send("/device/redeem", ticketProof(ticket, vm1)),
        srv.send("/device/redeem", ticketProof(ticket, vm2)),
      ])
    ).sort((left, right) => left.status - right.status);
    if (!a || !b) throw new Error("Expected both redemption responses");
    expect(a.status).toBe(200);
    expect(b).toEqual(unknown);
    expect(await srv.send("/device/redeem", ticketProof(ticket, vm2))).toEqual(
      unknown,
    );
    const issued = JSON.parse(a.text) as {
      token: string;
      id: string;
      device: string;
      session: string;
      expiresAt: number;
    };
    expect(issued.device).toBe("headless-vm");
    const created = await srv.send(
      `/p/${project}/command`,
      {
        requestId: "create-1",
        op: "issue.create",
        input: { title: "Joined VM" },
        context: { actor: { kind: "agent", id: "worker" } },
      },
      { authorization: `Bearer ${issued.token}` },
    );
    expect(created.status).toBe(200);
    const { result } = JSON.parse(created.text) as { result: { id: string } };
    const cmd = () =>
      srv.send(
        `/p/${project}/command`,
        {
          requestId: "check-1",
          op: "issue.show",
          input: { id: result.id },
          context: { actor: { kind: "agent", id: "worker" } },
        },
        { authorization: `Bearer ${issued.token}` },
      );
    expect((await cmd()).status).toBe(200);
    srv.host.tokens.revoke(db, seal, issued.id, Date.now());
    expect((await cmd()).status).toBe(401);
    const output = JSON.stringify([
      logs.mock.calls,
      audit.mock.calls,
      a.text,
      b.text,
      unknown.text,
    ]);
    expect(output).not.toContain(ticket.secret);
  } finally {
    logs.mockRestore();
    audit.mockRestore();
  }
}, 15_000);

test("handleDeviceRequest identifies ticket redemptions by own enumerable secret field", async () => {
  const db = makeDatabase();
  cleanup.push(() => db.close());
  const seal = randomBytes(32).toString("hex");
  const now = Date.now() - day;
  const vm = newKey();
  const login = requestDevice(
    db,
    seal,
    project,
    {
      publicKey: vm.publicKey,
      device: "phone",
      name: "Phone",
      requester: "owner",
      session: "s1",
      ttlMs: minute,
    },
    now,
  );
  approve(db, seal, login.id, login.fingerprint, now + 1);
  const loginProof = Object.create({
    secret: randomBytes(32).toString("base64url"),
  }) as Record<string, unknown>;
  loginProof.id = login.id;
  loginProof.publicKey = vm.publicKey;
  loginProof.signature = sign(
    null,
    deviceLoginMessage(project, login.id, vm.publicKey),
    vm.privateKey,
  ).toString("base64url");
  Object.defineProperty(loginProof, "secret", {
    value: randomBytes(32).toString("base64url"),
    enumerable: false,
  });
  const loginResult = await handleDeviceRequest(
    db,
    seal,
    project,
    "redeem",
    loginProof,
    now + 2,
  );
  expect(Object.keys(loginResult)).toEqual(["token"]);

  const ticket = issueDeviceTicket(
    db,
    seal,
    project,
    { device: "vm-key" },
    now,
  );
  const ticketResult = await handleDeviceRequest(
    db,
    seal,
    project,
    "redeem",
    ticketProof(ticket, vm),
    now + 3,
  );
  expect(Object.keys(ticketResult).sort()).toEqual([
    "device",
    "expiresAt",
    "id",
    "session",
    "token",
  ]);
  expect(
    await failure(() =>
      handleDeviceRequest(
        db,
        seal,
        project,
        "redeem",
        {
          id: login.id,
          publicKey: vm.publicKey,
          signature: loginProof.signature,
          extra: "not-a-secret",
        },
        now + 4,
      ),
    ),
  ).toEqual(refused);
}, 10_000);
