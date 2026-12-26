import { restoreEnrollment } from "./device-proof.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { Unavailable } from "../generated/types.ts";
import {
  credentialTokenHandle,
  inlineCloudToken,
  type CredentialKey,
  type CredentialStore,
  type DeviceCredential,
} from "./cloud-profile.ts";
import { isUnavailable } from "./secret-provider.ts";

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

export function credentialStoreUnavailable(store?: Unavailable): ForgeFailure {
  return new ForgeFailure({
    code: "UNAVAILABLE",
    message:
      store?.reason ??
      "The cloud credential is in the Forge handle store, but that store is unavailable",
    retry: "never",
    repair:
      store?.remedy ??
      "Unlock the credential store, or run forge auth login again.",
  });
}

async function resolveStoredCredential(
  found: DeviceCredential,
  handles: CredentialStore["handles"],
): Promise<DeviceCredential> {
  const handle = credentialTokenHandle(found.token, found.id);
  if (handle === undefined) return found;
  if (handles === undefined || isUnavailable(handles))
    throw credentialStoreUnavailable(handles);
  let value: string | undefined | Unavailable;
  try {
    value = await handles.get(handle);
  } catch {
    throw credentialStoreUnavailable();
  }
  if (isUnavailable(value)) throw credentialStoreUnavailable(value);
  if (value === undefined)
    throw failure(
      "AUTH_REQUIRED",
      "No usable cloud credential is stored; run forge auth login.",
    );
  let privateKey: string | undefined;
  if (value.startsWith("[")) {
    try {
      const bundle: unknown = JSON.parse(value);
      if (Array.isArray(bundle) && typeof bundle[1] === "string")
        privateKey = bundle[1];
      value =
        Array.isArray(bundle) &&
        bundle.length === 2 &&
        typeof bundle[0] === "string" &&
        typeof bundle[1] === "string"
          ? bundle[0]
          : "";
    } catch {
      value = "";
    }
  }
  if (!inlineCloudToken(value, found.id))
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message:
        "The Forge handle store returned a cloud credential that failed its checks.",
      retry: "never",
      repair: "Run forge auth login again.",
    });
  return restoreEnrollment(found, { ...found, token: value }, privateKey);
}

export async function resolveCredential(
  credentials: Pick<CredentialStore, "lookup" | "handles">,
  key: CredentialKey,
  nowMs: number,
): Promise<DeviceCredential> {
  return resolveStoredCredential(
    requireCredential(credentials, key, nowMs),
    credentials.handles,
  );
}

export async function resolveProjectCredential(
  credentials: Pick<CredentialStore, "lookupProject" | "handles">,
  key: { readonly origin: string; readonly project: string },
  nowMs: number,
): Promise<DeviceCredential> {
  const found = credentials.lookupProject(key, nowMs);
  if (found === undefined)
    throw failure(
      "AUTH_REQUIRED",
      "No usable cloud credential is stored; run forge auth login.",
    );
  return resolveStoredCredential(found, credentials.handles);
}
