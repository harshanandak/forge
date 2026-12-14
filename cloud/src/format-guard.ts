import { failed } from "./issue-commands.ts";
import { isStatePath } from "./state-access.ts";

export const WORKER_FORMAT_VERSION = 1;
export const MIN_FORMAT_VAR = "FORGE_CLOUD_MIN_FORMAT_VERSION";

const POSITIVE_INT = /^[1-9][0-9]{0,8}$/;
const INVALID_CONFIG = "Cloud Worker format guard configuration is invalid";
const BINARY_TOO_OLD =
  "Cloud Worker binary is older than the required format version";

export type FormatGuardResult =
  | { readonly ok: true; readonly requiredVersion: number | undefined }
  | {
      readonly ok: false;
      readonly reason: "invalid_config" | "binary_too_old";
      readonly message: string;
    };

export function checkIngressFormat(
  env: Readonly<Record<string, unknown>>,
  supportedVersion = WORKER_FORMAT_VERSION,
): FormatGuardResult {
  const raw = env[MIN_FORMAT_VAR];
  if (raw === undefined || raw === "")
    return { ok: true, requiredVersion: undefined };
  if (typeof raw !== "string" || !POSITIVE_INT.test(raw))
    return { ok: false, reason: "invalid_config", message: INVALID_CONFIG };
  const requiredVersion = Number(raw);
  if (!Number.isSafeInteger(requiredVersion) || requiredVersion < 1)
    return { ok: false, reason: "invalid_config", message: INVALID_CONFIG };
  if (requiredVersion > supportedVersion)
    return { ok: false, reason: "binary_too_old", message: BINARY_TOO_OLD };
  return { ok: true, requiredVersion };
}

export function ingressFormatRefusal(
  request: Request,
  env: Readonly<Record<string, unknown>>,
  supportedVersion = WORKER_FORMAT_VERSION,
): Response | undefined {
  const checked = checkIngressFormat(env, supportedVersion);
  if (checked.ok) return undefined;
  void request.body?.cancel().catch(() => undefined);
  const error = {
    code: "UNAVAILABLE",
    message: checked.message,
    retry: "never",
  } as const;
  return Response.json(
    isStatePath(request) ? failed(error) : { ok: false, error },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}
