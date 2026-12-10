import { ForgeFailure } from "../contract/failure.ts";
import type { CredentialKey, CredentialStore } from "./cloud-profile.ts";

const failure = (code: string, message: string) =>
  new ForgeFailure({ code, message, retry: "never" });

export class CloudCommandFailure extends ForgeFailure {
  readonly result: Record<string, unknown>;
  constructor(result: Record<string, unknown>) {
    super({
      code: "APPROVAL_REQUIRED",
      message: "Fresh owner approval is required",
      retry: "never",
    });
    this.result = result;
  }
}

export function requireCredential(
  credentials: Pick<CredentialStore, "lookup">,
  key: CredentialKey,
  nowMs: number,
): NonNullable<ReturnType<CredentialStore["lookup"]>> {
  const found = credentials.lookup(key, nowMs);
  if (found === undefined)
    throw failure(
      "AUTH_REQUIRED",
      "No usable cloud credential is stored; run forge auth login.",
    );
  return found;
}
