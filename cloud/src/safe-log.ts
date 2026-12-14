import { createHash } from "node:crypto";
import { ForgeFailure } from "../../src/contract/failure.ts";

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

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
): Readonly<Record<string, string>> {
  const code = safeErrorCode(error);
  return {
    event,
    errorName: safeErrorName(error),
    ...(code === undefined ? {} : { code }),
    ...(extra?.route === undefined ? {} : { route: extra.route }),
    ...(extra?.project === undefined
      ? {}
      : { projectHash: sha256Hex(extra.project) }),
  };
}

export function safeErrorLog(
  event: string,
  error: unknown,
  extra?: { readonly route?: string; readonly project?: string },
): void {
  console.error(JSON.stringify(safeErrorPayload(event, error, extra)));
}

export interface PseudonymizedTokenAudit {
  readonly deviceHash?: string;
  readonly sessionHash?: string;
  readonly agentHash?: string;
  readonly harnessHash?: string;
  readonly expiresAt?: string;
}

export function pseudonymizeTokenAudit(
  holder: Readonly<Record<string, unknown>>,
): PseudonymizedTokenAudit {
  return {
    ...(typeof holder.device === "string" && holder.device !== ""
      ? { deviceHash: sha256Hex(holder.device) }
      : {}),
    ...(typeof holder.session === "string" && holder.session !== ""
      ? { sessionHash: sha256Hex(holder.session) }
      : {}),
    ...(typeof holder.agent === "string" && holder.agent !== ""
      ? { agentHash: sha256Hex(holder.agent) }
      : {}),
    ...(typeof holder.harness === "string" && holder.harness !== ""
      ? { harnessHash: sha256Hex(holder.harness) }
      : {}),
    ...(typeof holder.expiresAt === "string"
      ? { expiresAt: holder.expiresAt }
      : {}),
  };
}
