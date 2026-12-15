import { Buffer } from "node:buffer";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { parseJsonWithUniqueNames } from "../../src/contract/json-unique-names.ts";
import { canonicalJson, isObject } from "../../src/core/config/pointer.ts";
import { platformKeyWrap, type KeyWrapPort } from "./v3-dek.ts";

const KEY_BYTES = 32;
const KMS_TIMEOUT_MS = 5_000;
const CONTEXT_KEY = "context";
const KEY_ARN =
  /^arn:(aws(?:-[a-z0-9-]+)?):kms:([a-z0-9-]+):\d{12}:key\/(mrk-[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const KMS_MESSAGE =
  "The project data key cannot be unwrapped by the configured key";

export type AwsKmsCredentials = Readonly<{
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}>;

export type AwsKmsSignRequest = Readonly<{
  url: string;
  target: string;
  body: string;
  signal: AbortSignal;
}>;

export type KmsFetcher = (
  input: Request,
  init?: RequestInit,
) => Promise<Response>;

export type AwsKmsSigner = (request: AwsKmsSignRequest) => Promise<Request>;
export type AwsKmsSignerFactory = (
  credentials: AwsKmsCredentials,
) => AwsKmsSigner;

let signerFactory: AwsKmsSignerFactory | undefined;

export function installAwsKmsSignerFactory(factory: AwsKmsSignerFactory) {
  signerFactory = factory;
}

const kmsUnavailable = () =>
  new ForgeFailure({
    code: "KMS_UNAVAILABLE",
    message: KMS_MESSAGE,
    retry: "never",
  });

const configuration = (variable: string, problem: string) =>
  new ForgeFailure({
    code: "UNAVAILABLE",
    message: `${variable} ${problem}`,
    retry: "never",
  });

type CustomerArn = Readonly<{
  text: string;
  partition: string;
  region: string;
}>;

function keyArn(text: string): CustomerArn | undefined {
  const match = KEY_ARN.exec(text);
  if (match === null) return undefined;
  return { text, partition: match[1]!, region: match[2]! };
}

function customerArn(
  env: Readonly<Record<string, unknown>>,
  project: string,
): CustomerArn | undefined {
  const text = env.CLOUD_CUSTOMER_KEYS;
  if (text === undefined) return undefined;
  if (typeof text !== "string") throw keysConfiguration();
  let parsed: unknown;
  try {
    parsed = parseJsonWithUniqueNames(text);
  } catch {
    throw keysConfiguration();
  }
  if (!isObject(parsed)) throw keysConfiguration();
  if (!Object.hasOwn(parsed, project)) return undefined;
  const value = parsed[project];
  const arn = typeof value === "string" ? keyArn(value) : undefined;
  if (arn === undefined) throw keysConfiguration();
  return arn;
}

const keysConfiguration = () =>
  configuration(
    "CLOUD_CUSTOMER_KEYS",
    "must be a JSON object mapping project names to full AWS KMS key ARNs",
  );

function credential(env: Readonly<Record<string, unknown>>, name: string) {
  const value = env[name];
  if (typeof value !== "string" || value.length === 0)
    throw configuration(name, "is required for a customer KMS key");
  return value;
}

function binary(text: unknown): Uint8Array | undefined {
  if (typeof text !== "string" || !BASE64.test(text)) return undefined;
  return new Uint8Array(Buffer.from(text, "base64"));
}

function encryptionContext(context: readonly (string | number)[]) {
  return { [CONTEXT_KEY]: canonicalJson(context) };
}

export function projectKeyWrap(
  env: Readonly<Record<string, unknown>>,
  project: string,
  fetcher: KmsFetcher = fetch,
): KeyWrapPort | undefined {
  const arn = customerArn(env, project);
  if (arn === undefined) return platformKeyWrap(env);
  const accessKeyId = credential(env, "CLOUD_KMS_ACCESS_KEY_ID");
  const secretAccessKey = credential(env, "CLOUD_KMS_SECRET_ACCESS_KEY");
  if (signerFactory === undefined) throw kmsUnavailable();
  const signer = signerFactory({
    accessKeyId,
    secretAccessKey,
    region: arn.region,
  });
  const keyId = arn.text;
  const suffix =
    arn.partition === "aws-cn" ? "amazonaws.com.cn" : "amazonaws.com";
  const url = `https://kms.${arn.region}.${suffix}/`;

  async function call(target: string, body: unknown) {
    const signal = AbortSignal.timeout(KMS_TIMEOUT_MS);
    try {
      const request = await signer({
        url,
        target,
        body: JSON.stringify(body),
        signal,
      });
      const response = await fetcher(request, { signal });
      if (!response.ok) throw new Error("KMS refused");
      const parsed: unknown = await response.json();
      if (!isObject(parsed) || parsed.KeyId !== keyId)
        throw new Error("KMS answered another key");
      return parsed;
    } catch {
      throw kmsUnavailable();
    }
  }

  return {
    kekId: keyId,
    async wrap(dek, context) {
      const parsed = await call("TrentService.Encrypt", {
        KeyId: keyId,
        Plaintext: Buffer.from(dek).toString("base64"),
        EncryptionContext: encryptionContext(context),
      });
      const ciphertext = parsed.CiphertextBlob;
      if (
        typeof ciphertext !== "string" ||
        ciphertext.length === 0 ||
        !BASE64.test(ciphertext)
      )
        throw kmsUnavailable();
      return ciphertext;
    },
    async unwrap(kekId, wrapped, context) {
      if (kekId.startsWith("kek-")) {
        const platform = platformKeyWrap(env);
        if (platform !== undefined)
          return platform.unwrap(kekId, wrapped, context);
        throw kmsUnavailable();
      }
      if (kekId !== keyId) throw kmsUnavailable();
      const parsed = await call("TrentService.Decrypt", {
        KeyId: keyId,
        CiphertextBlob: wrapped,
        EncryptionContext: encryptionContext(context),
      });
      const plaintext = binary(parsed.Plaintext);
      if (plaintext === undefined || plaintext.length !== KEY_BYTES)
        throw kmsUnavailable();
      return plaintext;
    },
  };
}
