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

const missingCredential =
  "No usable cloud credential is stored. Check FORGE_DEVICE_ROOT and run forge auth login or forge remote connect.";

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
  if (
    !found &&
    "renew" in credentials &&
    credentials.lookup(key, -Infinity)?.renewal
  )
    throw failure(
      "AUTH_EXPIRED",
      "Device access expired. Release claims first, mint a new keyed token and reconnect with forge remote connect.",
    );
  if (found === undefined) throw failure("AUTH_REQUIRED", missingCredential);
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

export async function resolveStoredCredential(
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
  if (value === undefined) throw failure("AUTH_REQUIRED", missingCredential);
  if (value.startsWith("[")) {
    try {
      const bundle: unknown = JSON.parse(value);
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
  return { ...found, token: value };
}

export async function resolveCredential(
  credentials: Pick<CredentialStore, "lookup" | "handles" | "renew">,
  key: CredentialKey,
  nowMs: number,
): Promise<DeviceCredential> {
  const renewed = await credentials.renew?.(key, nowMs);
  if (renewed) return renewed;
  const found = requireCredential(credentials, key, nowMs);
  try {
    return await resolveStoredCredential(found, credentials.handles);
  } catch (error) {
    if (!(
      error instanceof ForgeFailure && error.error.code === "AUTH_REQUIRED"
    ))
      throw error;
    const again = requireCredential(credentials, key, nowMs);
    if (again.token === found.token) throw error;
    return resolveStoredCredential(again, credentials.handles);
  }
}

export async function resolveProjectCredential(
  credentials: Pick<CredentialStore, "lookupProject" | "handles">,
  key: { readonly origin: string; readonly project: string },
  nowMs: number,
): Promise<DeviceCredential> {
  return resolveChangingCredential(
    () => credentials.lookupProject(key, nowMs),
    credentials.handles,
  );
}

export async function resolveChangingCredential(
  lookup: () => DeviceCredential | undefined,
  handles: CredentialStore["handles"],
): Promise<DeviceCredential> {
  let found = lookup();
  if (!found) throw failure("AUTH_REQUIRED", missingCredential);
  for (let retries = 0; ; retries++) {
    try {
      return await resolveStoredCredential(found, handles);
    } catch (error) {
      if (
        retries >= 3 ||
        !(error instanceof ForgeFailure) ||
        error.error.code !== "AUTH_REQUIRED"
      )
        throw error;
      const again = lookup();
      if (!again || again.token === found.token) throw error;
      found = again;
    }
  }
}
