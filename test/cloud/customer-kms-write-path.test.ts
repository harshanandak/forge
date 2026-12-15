import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { installAwsKmsSigning } from "../../cloud/src/adapters/aws-kms/index.ts";
import { portableObjectStore } from "../../cloud/src/portable-object-store.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { V3_DEK } from "../../cloud/src/v3-dek.ts";
import { readPortableObject } from "../../cloud/src/v3-restore.ts";
import { storageRowCipher } from "../../cloud/src/v3-rows.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

installAwsKmsSigning();

const timeout = 30_000;
const time = Date.parse("2026-12-15T03:00:00.000Z");
const project = "a";
const arn =
  "arn:aws:kms:us-east-1:123456789012:key/123e4567-e89b-42d3-a456-426614174000";
const actor = { kind: "agent", id: "fixture" } as const;
const identity = "9b8a7c6d-5e4f-4a3b-9c2d-1e0f2a3b4c5d";

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type KmsCall = Readonly<{
  target: string | null;
  body: Record<string, unknown>;
}>;

function fakeKms() {
  let enabled = true;
  let decrypts = true;
  const calls: KmsCall[] = [];
  const plaintexts = new Map<string, string>();
  const fetcher = async (input: Request) => {
    const body = JSON.parse(await input.text()) as Record<string, unknown>;
    const target = input.headers.get("x-amz-target");
    calls.push({ target, body });
    if (!enabled || (target === "TrentService.Decrypt" && !decrypts))
      return Response.json({ message: "refused" }, { status: 400 });
    if (
      target === "TrentService.Encrypt" &&
      body.KeyId === arn &&
      typeof body.Plaintext === "string"
    ) {
      const ciphertext = randomBytes(24).toString("base64");
      plaintexts.set(ciphertext, body.Plaintext);
      return Response.json({ KeyId: arn, CiphertextBlob: ciphertext });
    }
    if (
      target === "TrentService.Decrypt" &&
      body.KeyId === arn &&
      typeof body.CiphertextBlob === "string"
    ) {
      const plaintext = plaintexts.get(body.CiphertextBlob);
      if (plaintext !== undefined)
        return Response.json({ KeyId: arn, Plaintext: plaintext });
    }
    return Response.json({ message: "refused" }, { status: 400 });
  };
  return {
    calls,
    fetcher,
    revoke() {
      enabled = false;
    },
    encryptOnly() {
      decrypts = false;
    },
  };
}

type Kms = ReturnType<typeof fakeKms>;
type Fixture = ReturnType<typeof guardFixture>;
type Reply = { status: number; body: unknown };

const baseEnv = (kek: string) => ({
  FORGE_CLOUD_PROJECT: project,
  FORGE_CLOUD_ID_PREFIX: "forge",
  CLOUD_KEK_CURRENT: kek,
});

const mappedEnv = (kek: string, extra: Record<string, unknown> = {}) => ({
  ...baseEnv(kek),
  CLOUD_CUSTOMER_KEYS: JSON.stringify({ [project]: arn }),
  CLOUD_KMS_ACCESS_KEY_ID: "test-access-key",
  CLOUD_KMS_SECRET_ACCESS_KEY: "test-secret-key",
  ...extra,
});

const ownerHeaders = () => ({
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(Date.now() + 3_600_000),
});

async function provisioned(env: Record<string, unknown>, kms: Kms) {
  const f = guardFixture(env, undefined, { kmsFetch: kms.fetcher });
  expect((await f.send(probe, {})).status).toBe(200);
  return f;
}

async function acceptedSocket(f: Fixture) {
  const issued = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  expect(issued.status).toBe(200);
  const token = (issued.body as { value: { token: string } }).value.token;
  const response = await f.fetch(
    f.request("sync", undefined, {
      authorization: `Bearer ${token}`,
      upgrade: "websocket",
    }),
  );
  expect(response.status).toBe(101);
  const socket = f.socketHub.open().at(-1);
  if (socket === undefined) throw new Error("expected an accepted socket");
  return socket;
}

function command(
  f: Fixture,
  op: string,
  input: unknown,
  requestId: string,
): Promise<Reply> {
  return f.send(
    `${probe}/command`,
    { op, requestId, input, context: { actor } },
    ownerHeaders(),
  );
}

const writeIssue = (f: Fixture, title: string, requestId = title) =>
  command(f, "issue.create", { title }, requestId);

const showIssue = (f: Fixture, requestId: string) =>
  command(f, "issue.show", { id: "forge-1" }, requestId);

const dekRow = (f: Fixture) =>
  f.db
    .query<{ kek_id: string; wrapped: string }, []>(
      `SELECT kek_id, wrapped FROM ${V3_DEK}`,
    )
    .get()!;

const commitCount = (f: Fixture) =>
  f.db
    .query<{ n: number }, []>("SELECT count(*) AS n FROM cloud_v3_commits")
    .get()!.n;

const errorCode = (reply: Reply) =>
  (reply.body as { error?: { code?: string } }).error?.code;

function duringNextWrite(f: Fixture, effect: () => void) {
  const original = f.storage.transactionSync.bind(f.storage);
  let armed = true;
  f.storage.transactionSync = <T>(body: () => T): T =>
    original(() => {
      if (armed) {
        armed = false;
        effect();
      }
      return body();
    });
}

test(
  "a mapped new project writes rows under the customer ARN",
  async () => {
    const kms = fakeKms();
    const f = await provisioned(mappedEnv(newKey()), kms);
    try {
      const written = await writeIssue(f, "customer-write");
      expect(written.status).toBe(200);
      expect(dekRow(f).kek_id).toBe(arn);
      expect(
        f.db
          .query<{ n: number }, []>(
            "SELECT count(*) AS n FROM cloud_v3_commits WHERE typeof(body)='blob'",
          )
          .get()!.n,
      ).toBeGreaterThan(0);
      expect(
        kms.calls.some(
          (call) =>
            call.target === "TrentService.Encrypt" && call.body.KeyId === arn,
        ),
      ).toBe(true);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "an existing platform project moves to its customer key at the alarm and old rows still open",
  async () => {
    const kek = newKey();
    const kms = fakeKms();
    const f = await provisioned(baseEnv(kek), kms);
    try {
      expect((await writeIssue(f, "platform-before-move")).status).toBe(200);
      const before = dekRow(f);
      expect(before.kek_id).toMatch(/^kek-/);
      Object.assign(f.env, {
        CLOUD_CUSTOMER_KEYS: JSON.stringify({ [project]: arn }),
        CLOUD_KMS_ACCESS_KEY_ID: "test-access-key",
        CLOUD_KMS_SECRET_ACCESS_KEY: "test-secret-key",
      });
      f.restart();
      await f.alarm();
      expect(dekRow(f).kek_id).toBe(arn);
      const shown = await showIssue(f, "show-after-move");
      expect(shown.status).toBe(200);
      expect(JSON.stringify(shown.body)).toContain("platform-before-move");
      expect(kms.calls.map((call) => call.target)).toEqual([
        "TrentService.Encrypt",
        "TrentService.Decrypt",
      ]);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "after revocation a write succeeds inside the window and is refused after it with no row committed",
  async () => {
    const kms = fakeKms();
    const f = await provisioned(mappedEnv(newKey()), kms);
    try {
      expect((await writeIssue(f, "before-revocation")).status).toBe(200);
      const socket = await acceptedSocket(f);
      kms.revoke();
      setSystemTime(time + 1_000);
      expect((await writeIssue(f, "inside-window")).status).toBe(200);
      f.project().webSocketMessage(socket, "ping");
      expect(socket.closes).toEqual([]);
      setSystemTime(time + 300_001);
      f.project().webSocketMessage(socket, "ping");
      expect(socket.closes).toEqual([
        { code: 4410, reason: "project restored" },
      ]);
      const before = commitCount(f);
      const refused = await writeIssue(f, "after-window");
      expect(refused.status).toBe(503);
      expect(errorCode(refused)).toBe("KMS_UNAVAILABLE");
      expect(commitCount(f)).toBe(before);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a customer key with under sixty seconds left is unwrapped again and a failed refresh unbinds the cipher",
  async () => {
    const kms = fakeKms();
    const f = await provisioned(mappedEnv(newKey()), kms);
    try {
      expect((await writeIssue(f, "refresh-base")).status).toBe(200);
      const decrypts = () =>
        kms.calls.filter((call) => call.target === "TrentService.Decrypt")
          .length;
      const initial = decrypts();
      setSystemTime(time + 241_000);
      expect((await showIssue(f, "refresh-read")).status).toBe(200);
      expect(decrypts()).toBe(initial + 1);
      setSystemTime(time + 482_000);
      kms.revoke();
      const refused = await showIssue(f, "refresh-refused");
      expect(refused.status).toBe(503);
      expect(errorCode(refused)).toBe("KMS_UNAVAILABLE");
      expect(storageRowCipher(f.storage)).toBeUndefined();
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "the deadline passing between load and commit refuses the write",
  async () => {
    const kms = fakeKms();
    const f = await provisioned(mappedEnv(newKey()), kms);
    try {
      const before = commitCount(f);
      duringNextWrite(f, () => setSystemTime(time + 300_001));
      const refused = await writeIssue(f, "deadline-at-commit");
      expect(refused.status).toBe(503);
      expect(errorCode(refused)).toBe("KMS_UNAVAILABLE");
      expect(commitCount(f)).toBe(before);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a changed active row version or key id refuses the write inside the commit",
  async () => {
    for (const change of [
      `UPDATE ${V3_DEK} SET version=99`,
      `UPDATE ${V3_DEK} SET kek_id='kek-changed'`,
    ]) {
      const kms = fakeKms();
      const f = await provisioned(mappedEnv(newKey()), kms);
      try {
        const before = commitCount(f);
        duringNextWrite(f, () => writableStore(f.storage).run(change));
        const refused = await writeIssue(f, `changed-${change.length}`);
        expect(refused.status).toBe(503);
        expect(errorCode(refused)).toBe("KMS_UNAVAILABLE");
        expect(commitCount(f)).toBe(before);
      } finally {
        f.db.close();
      }
    }
  },
  timeout,
);

test(
  "an Encrypt-only customer key commits no rewrap and the project keeps working on the platform key",
  async () => {
    const kek = newKey();
    const kms = fakeKms();
    kms.encryptOnly();
    const f = await provisioned(baseEnv(kek), kms);
    try {
      expect((await writeIssue(f, "encrypt-only-before")).status).toBe(200);
      const before = dekRow(f);
      Object.assign(f.env, {
        CLOUD_CUSTOMER_KEYS: JSON.stringify({ [project]: arn }),
        CLOUD_KMS_ACCESS_KEY_ID: "test-access-key",
        CLOUD_KMS_SECRET_ACCESS_KEY: "test-secret-key",
      });
      f.restart();
      await f.alarm();
      expect(dekRow(f)).toEqual(before);
      expect((await writeIssue(f, "encrypt-only-after")).status).toBe(200);
      expect(kms.calls.map((call) => call.target)).toEqual([
        "TrentService.Encrypt",
        "TrentService.Decrypt",
      ]);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "an unmapped platform project still serves an idle websocket after five minutes",
  async () => {
    const kms = fakeKms();
    const f = await provisioned(baseEnv(newKey()), kms);
    try {
      const socket = await acceptedSocket(f);
      setSystemTime(time + 300_001);
      f.project().webSocketMessage(socket, "ping");
      expect(socket.closes).toEqual([]);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

function fakeR2() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    put(key: string, bytes: Uint8Array) {
      objects.set(key, bytes.slice());
      return Promise.resolve({});
    },
    get(key: string) {
      const stored = objects.get(key);
      if (stored === undefined) return Promise.resolve(null);
      const copy = stored.slice();
      return Promise.resolve({
        size: stored.length,
        arrayBuffer: () => Promise.resolve(copy.buffer),
      });
    },
  };
}

async function checkpointed(f: Fixture) {
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!(reply.body as { value: { more: boolean } }).value.more) return;
  }
  throw new Error("checkpoint did not finish");
}

test(
  "portable objects for a mapped project seal and open under the customer ARN",
  async () => {
    const kms = fakeKms();
    const r2 = fakeR2();
    const env = mappedEnv(newKey(), { FORGE_V3_PORTABLE_R2: r2 });
    const f = await provisioned(env, kms);
    try {
      expect((await writeIssue(f, "portable-customer")).status).toBe(200);
      await checkpointed(f);
      const exported = await f.send("export", { projectIdentity: identity });
      expect(exported.status).toBe(200);
      const value = (
        exported.body as {
          value: { pin: string; r2Key?: string };
        }
      ).value;
      expect(value.r2Key).toBeTypeOf("string");
      const key = value.r2Key!;
      const stored = r2.objects.get(`sealed/${String(f.context.id)}/${key}`);
      expect(stored).toBeDefined();
      expect(Buffer.from(stored!.subarray(0, 8)).toString()).toBe("FORGER2E");
      expect(Buffer.from(stored!).includes(Buffer.from(arn))).toBe(true);
      const reader = portableObjectStore(
        env,
        undefined,
        () => ({ project, scope: String(f.context.id) }),
        kms.fetcher,
      )!;
      const before = kms.calls.length;
      const opened = await reader.get(key);
      expect(opened).not.toBeNull();
      expect(readPortableObject(f.seal(), key, opened!).pin).toBe(value.pin);
      expect(kms.calls.slice(before).map((call) => call.target)).toEqual([
        "TrentService.Decrypt",
      ]);
      expect(kms.calls.at(-1)?.body.KeyId).toBe(arn);
      expect(
        kms.calls.every(
          (call) => call.body.KeyId === undefined || call.body.KeyId === arn,
        ),
      ).toBe(true);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "an expired customer key cannot open a portable object after revocation",
  async () => {
    const kms = fakeKms();
    const r2 = fakeR2();
    const env = mappedEnv(newKey(), { FORGE_V3_PORTABLE_R2: r2 });
    const f = await provisioned(env, kms);
    try {
      expect((await writeIssue(f, "portable-expiry")).status).toBe(200);
      await checkpointed(f);
      const exported = await f.send("export", { projectIdentity: identity });
      expect(exported.status).toBe(200);
      const key = (exported.body as { value: { r2Key: string } }).value.r2Key;
      const reader = portableObjectStore(
        env,
        f.context.storage,
        () => ({ project, scope: String(f.context.id) }),
        kms.fetcher,
      )!;
      kms.revoke();
      expect(await reader.get(key)).not.toBeNull();
      setSystemTime(time + 300_001);
      const failure: unknown = await reader.get(key).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ error: { code: "KMS_UNAVAILABLE" } });
    } finally {
      f.db.close();
    }
  },
  timeout,
);
