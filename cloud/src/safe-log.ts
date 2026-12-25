import { createHash, createHmac } from "node:crypto";
import { ForgeFailure } from "../../src/contract/failure.ts";

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const AUDIT_KEY_PURPOSE = "forge/cloud/auth-log-pseudonym/1";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function safeErrorName(error: unknown): string {
  return error instanceof Error && SAFE_NAME.test(error.name)
    ? error.name
    : "UnknownError";
}

function safeErrorCode(error: unknown): string | undefined {
  if (error instanceof ForgeFailure && SAFE_CODE.test(error.error.code))
    return error.error.code;
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && SAFE_CODE.test(code)) return code;
  }
  return undefined;
}

export function safeErrorPayload(
  event: string,
  error: unknown,
  extra?: { readonly route?: string; readonly project?: string },
  key?: Uint8Array,
): Readonly<Record<string, string>> {
  const code = safeErrorCode(error);
  const derived =
    extra?.project !== undefined && extra.project !== ""
      ? deriveAuditKey(key)
      : undefined;
  const projectHash =
    derived !== undefined && extra?.project !== undefined
      ? pseudonymizeField(derived, "project", extra.project)
      : undefined;
  return {
    event,
    errorName: safeErrorName(error),
    ...(code === undefined ? {} : { code }),
    ...(extra?.route === undefined ? {} : { route: extra.route }),
    ...(projectHash === undefined ? {} : { projectHash }),
  };
}

export function safeErrorLog(
  event: string,
  error: unknown,
  extra?: { readonly route?: string; readonly project?: string },
  key?: Uint8Array,
): void {
  console.error(JSON.stringify(safeErrorPayload(event, error, extra, key)));
}

export interface PseudonymizedTokenAudit {
  readonly deviceHash?: string;
  readonly sessionHash?: string;
  readonly agentHash?: string;
  readonly harnessHash?: string;
  readonly expiresAt?: string;
}

function deriveAuditKey(key: Uint8Array | undefined): Buffer | undefined {
  if (!(key instanceof Uint8Array) || key.byteLength < 32) return undefined;
  return createHmac("sha256", key).update(AUDIT_KEY_PURPOSE, "utf8").digest();
}

function pseudonymizeField(
  derivedKey: Buffer,
  field: string,
  value: string,
): string {
  return createHmac("sha256", derivedKey)
    .update(JSON.stringify([field, value]), "utf8")
    .digest("hex");
}

export function pseudonymizeTokenAudit(
  holder: Readonly<Record<string, unknown>>,
  key?: Uint8Array,
): PseudonymizedTokenAudit {
  const derived = deriveAuditKey(key);
  const hash = (field: string, value: unknown): string | undefined =>
    derived !== undefined && typeof value === "string" && value !== ""
      ? pseudonymizeField(derived, field, value)
      : undefined;
  const deviceHash = hash("device", holder.device);
  const sessionHash = hash("session", holder.session);
  const agentHash = hash("agent", holder.agent);
  const harnessHash = hash("harness", holder.harness);
  return {
    ...(deviceHash === undefined ? {} : { deviceHash }),
    ...(sessionHash === undefined ? {} : { sessionHash }),
    ...(agentHash === undefined ? {} : { agentHash }),
    ...(harnessHash === undefined ? {} : { harnessHash }),
    ...(typeof holder.expiresAt === "string"
      ? { expiresAt: holder.expiresAt }
      : {}),
  };
}
