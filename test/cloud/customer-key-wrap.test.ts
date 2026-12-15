import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { installAwsKmsSigning } from "../../cloud/src/adapters/aws-kms/index.ts";
import { projectKeyWrap } from "../../cloud/src/customer-key-wrap.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  activeDek,
  DekCache,
  platformKeyWrap,
  rewrapDeks,
  V3_DEK,
  contextOf,
} from "../../cloud/src/v3-dek.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import type { ForgeFailure } from "../../src/contract/failure.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { browserStorage } from "./browser-storage.fixture.ts";

installAwsKmsSigning();

const timeout = 30_000;
const project = "customer-project";
const scope = { project, scope: "do-1" };
const arn =
  "arn:aws:kms:us-east-1:123456789012:key/123e4567-e89b-42d3-a456-426614174000";
const accessKeyId = "ACCESS_KEY_ID_THAT_MUST_NOT_LEAK";
const secretAccessKey = "SECRET_ACCESS_KEY_THAT_MUST_NOT_LEAK";
const endpoint = "https://kms.us-east-1.amazonaws.com/";
const newKek = () => randomBytes(32).toString("base64url");

type KmsCall = Readonly<{
  target: string | null;
  contentType: string | null;
  url: string;
  body: Record<string, unknown>;
  signed: boolean;
  signal: AbortSignal | null;
}>;

type KmsOverride = (
  call: KmsCall,
) => Response | undefined | Promise<Response | undefined>;

function fakeKms(expectedArn = arn, override?: KmsOverride) {
  const calls: KmsCall[] = [];
  const plaintexts = new Map<string, { plaintext: string; context: unknown }>();
  const fetcher = async (input: Request, init?: RequestInit) => {
    if (!(input instanceof Request)) throw new Error("expected a Request");
    const body = JSON.parse(await input.text()) as Record<string, unknown>;
    const call: KmsCall = {
      target: input.headers.get("x-amz-target"),
      contentType: input.headers.get("content-type"),
      url: input.url,
      body,
      signed:
        input.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256") ===
        true,
      signal: init?.signal ?? null,
    };
    calls.push(call);
    const replaced = await override?.(call);
    if (replaced !== undefined) return replaced;
    if (
      call.target === "TrentService.Encrypt" &&
      body.KeyId === expectedArn &&
      typeof body.Plaintext === "string"
    ) {
      const ciphertext = randomBytes(24).toString("base64");
      plaintexts.set(ciphertext, {
        plaintext: body.Plaintext,
        context: body.EncryptionContext,
      });
      return Response.json({ KeyId: expectedArn, CiphertextBlob: ciphertext });
    }
    if (
      call.target === "TrentService.Decrypt" &&
      body.KeyId === expectedArn &&
      typeof body.CiphertextBlob === "string"
    ) {
      const record = plaintexts.get(body.CiphertextBlob);
      if (
        record !== undefined &&
        canonicalJson(record.context) === canonicalJson(body.EncryptionContext)
      )
        return Response.json({
          KeyId: expectedArn,
          Plaintext: record.plaintext,
        });
    }
    return Response.json({ message: "fake KMS refusal" }, { status: 400 });
  };
  return { calls, fetcher };
}

function customerEnv(
  key: string | undefined = arn,
  extra: Readonly<Record<string, unknown>> = {},
) {
  return {
    CLOUD_CUSTOMER_KEYS:
      key === undefined ? "{}" : JSON.stringify({ [project]: key }),
    CLOUD_KMS_ACCESS_KEY_ID: accessKeyId,
    CLOUD_KMS_SECRET_ACCESS_KEY: secretAccessKey,
    ...extra,
  };
}

const database = (): SqlDatabase =>
  writableStore(browserStorage(new Database(":memory:")).storage);

async function failureOf(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    return error as ForgeFailure;
  }
  throw new Error("expected the operation to fail");
}

function syncFailureOf(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return error as ForgeFailure;
  }
  throw new Error("expected the operation to fail");
}

function rendered(error: ForgeFailure) {
  return `${String(error)} ${JSON.stringify(error.error)}`;
}

test(
  "a customer key wraps and unwraps through KMS with the DEK context and configured key id",
  async () => {
    const kms = fakeKms();
    const wrap = projectKeyWrap(customerEnv(), project, kms.fetcher)!;
    const dek = randomBytes(32);
    const context = contextOf(scope, 1, wrap.kekId);
    const wrapped = await wrap.wrap(dek, context);
    expect(await wrap.unwrap(wrap.kekId, wrapped, context)).toEqual(dek);
    expect(kms.calls.map((call) => call.target)).toEqual([
      "TrentService.Encrypt",
      "TrentService.Decrypt",
    ]);
    for (const call of kms.calls) {
      expect(call.url).toBe(endpoint);
      expect(call.contentType).toBe("application/x-amz-json-1.1");
      expect(call.signed).toBe(true);
      expect(call.signal).toBeInstanceOf(AbortSignal);
      expect(call.body.KeyId).toBe(arn);
      expect(call.body.EncryptionContext).toEqual({
        context: canonicalJson(context),
      });
    }
  },
  timeout,
);

test(
  "a changed DEK context is refused by KMS instead of opening the data key",
  async () => {
    const kms = fakeKms();
    const wrap = projectKeyWrap(customerEnv(), project, kms.fetcher)!;
    const context = contextOf(scope, 1, wrap.kekId);
    const wrapped = await wrap.wrap(randomBytes(32), context);
    const changed = contextOf(scope, 2, wrap.kekId);
    const failure = await failureOf(() =>
      wrap.unwrap(wrap.kekId, wrapped, changed),
    );
    expect(failure.error.code).toBe("KMS_UNAVAILABLE");
  },
  timeout,
);

test(
  "an unmapped project uses the platform wrapper without needing operator credentials",
  () => {
    const platformKek = newKek();
    const env = {
      CLOUD_KEK_CURRENT: platformKek,
      CLOUD_CUSTOMER_KEYS: JSON.stringify({ other: arn }),
    };
    const wrap = projectKeyWrap(env, project, async () => {
      throw new Error("network must not be called");
    });
    expect(wrap?.kekId).toBe(platformKeyWrap(env)?.kekId);
    expect(wrap?.kekId).toMatch(/^kek-/);
  },
  timeout,
);

test(
  "a mapped project with missing operator credentials refuses instead of falling back to the platform key",
  () => {
    for (const missing of [
      "CLOUD_KMS_ACCESS_KEY_ID",
      "CLOUD_KMS_SECRET_ACCESS_KEY",
    ]) {
      const env = {
        ...customerEnv(),
        CLOUD_KEK_CURRENT: newKek(),
        [missing]: undefined,
      };
      const failure = syncFailureOf(() =>
        projectKeyWrap(env, project, async () => {
          throw new Error("network must not be called");
        }),
      );
      expect(failure.error.code).toBe("UNAVAILABLE");
      expect(failure.error.message).toContain(missing);
      expect(failure.error.message).not.toContain(accessKeyId);
      expect(failure.error.message).not.toContain(secretAccessKey);
    }
  },
  timeout,
);

test(
  "malformed customer key JSON, key ARNs and alias ARNs name only the configuration variable",
  () => {
    const alias = arn.replace(/key\/[^/]+$/, "alias/production");
    for (const configured of [
      "not-json",
      "null",
      JSON.stringify([project]),
      JSON.stringify({ [project]: alias }),
      JSON.stringify({ [project]: arn.replace("key/", "alias/") }),
      `{"${project}":"${arn}","${project}":"${arn}"}`,
      JSON.stringify({
        [project]: "arn:aws:kms:us-east-1:123456789012:key/not-a-key",
      }),
    ]) {
      const failure = syncFailureOf(() =>
        projectKeyWrap(
          {
            ...customerEnv(),
            CLOUD_CUSTOMER_KEYS: configured,
          },
          project,
          async () => {
            throw new Error("network must not be called");
          },
        ),
      );
      expect(failure.error.code).toBe("UNAVAILABLE");
      expect(failure.error.message).toContain("CLOUD_CUSTOMER_KEYS");
      expect(failure.error.message).not.toContain(project);
      expect(failure.error.message).not.toContain(alias);
      expect(failure.error.message).not.toContain(arn);
    }
  },
  timeout,
);

test(
  "denied, server, timeout and wrong-key KMS replies fail closed without secret or ciphertext text",
  async () => {
    const dek = randomBytes(32);
    const dekText = Buffer.from(dek).toString("base64");
    const ciphertextText = "CIPHERTEXT_THAT_MUST_NOT_LEAK";
    const bodyText = "AWS_BODY_THAT_MUST_NOT_LEAK";
    const cases = [
      async () =>
        Response.json(
          { message: bodyText, ciphertext: ciphertextText },
          { status: 403 },
        ),
      async () =>
        Response.json(
          { message: bodyText, plaintext: dekText },
          { status: 500 },
        ),
      async () => {
        throw new DOMException("The operation timed out", "TimeoutError");
      },
      async () =>
        Response.json({
          KeyId: arn.replace("123e4567", "999e4567"),
          CiphertextBlob: ciphertextText,
          Plaintext: dekText,
        }),
    ] as const;
    for (const respond of cases) {
      const wrap = projectKeyWrap(
        customerEnv(),
        project,
        async (input, init) => {
          expect(init?.signal).toBeInstanceOf(AbortSignal);
          return respond();
        },
      )!;
      const failure = await failureOf(() =>
        wrap.wrap(dek, contextOf(scope, 1, wrap.kekId)),
      );
      expect(failure.error.code).toBe("KMS_UNAVAILABLE");
      const text = rendered(failure);
      for (const secret of [
        arn,
        accessKeyId,
        secretAccessKey,
        bodyText,
        dekText,
        ciphertextText,
      ])
        expect(text).not.toContain(secret);
    }
  },
  timeout,
);

test(
  "rewrapDeks moves a platform-wrapped row onto the customer ARN and the same DEK opens",
  async () => {
    const db = database();
    const platformKek = newKek();
    const platform = platformKeyWrap({ CLOUD_KEK_CURRENT: platformKek })!;
    const original = await activeDek(db, platform, new DekCache(), scope, 1);
    const kms = fakeKms();
    const customer = projectKeyWrap(
      customerEnv(arn, { CLOUD_KEK_CURRENT: platformKek }),
      project,
      kms.fetcher,
    )!;
    expect(customer.kekId).toBe(arn);
    expect(await rewrapDeks(db, customer, new DekCache(), scope)).toBe(1);
    const row = db.get(`SELECT kek_id FROM ${V3_DEK}`) as { kek_id: string };
    expect(row.kek_id).toBe(arn);
    expect(
      (await activeDek(db, customer, new DekCache(), scope, 2)).key,
    ).toEqual(original.key);
    expect(kms.calls.map((call) => call.target)).toEqual([
      "TrentService.Encrypt",
      "TrentService.Decrypt",
    ]);
  },
  timeout,
);

test(
  "a row under an ARN that is no longer configured fails closed without calling KMS",
  async () => {
    const db = database();
    const first = fakeKms();
    const customer = projectKeyWrap(customerEnv(), project, first.fetcher)!;
    await activeDek(db, customer, new DekCache(), scope, 1);
    const second = fakeKms();
    const env = {
      CLOUD_KEK_CURRENT: newKek(),
      CLOUD_CUSTOMER_KEYS: "{}",
    };
    const platform = projectKeyWrap(env, project, second.fetcher)!;
    const failure = await failureOf(() =>
      activeDek(db, platform, new DekCache(), scope, 2),
    );
    expect(failure.error.code).toBe("KMS_UNAVAILABLE");
    expect(rendered(failure)).not.toContain(arn);
    expect(second.calls).toHaveLength(0);
  },
  timeout,
);

test(
  "an aws-cn multi-region key ARN uses the China KMS endpoint",
  async () => {
    const chinaArn =
      "arn:aws-cn:kms:cn-north-1:123456789012:key/mrk-1234567890abcdef1234567890abcdef";
    const kms = fakeKms(chinaArn);
    const wrap = projectKeyWrap(customerEnv(chinaArn), project, kms.fetcher)!;
    const context = contextOf(scope, 1, wrap.kekId);
    const dek = randomBytes(32);
    const wrapped = await wrap.wrap(dek, context);
    expect(await wrap.unwrap(wrap.kekId, wrapped, context)).toEqual(dek);
    expect(kms.calls[0]?.url).toBe("https://kms.cn-north-1.amazonaws.com.cn/");
  },
  timeout,
);
