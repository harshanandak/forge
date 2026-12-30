import { randomBytes } from "node:crypto";
import {
  createCloudHttp,
  isCloudConnectionFailure,
  validateOrigin,
  validateProject,
} from "../../adapters/http/index.ts";
import {
  absoluteHomeFolder,
  decodeStartGrant,
  homeStartHash,
  parseHomeStart,
  verifyStartGrant,
} from "../../contract/home-start.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import type { CloudFetch } from "../../ports/cloud-http.ts";
import {
  approvalLink,
  pollForCredential,
  type CloudLoginDeps,
} from "../cloud-login.ts";
import {
  isCanonicalSigningKey,
  signingKeyFingerprint,
} from "../login-enrollment.ts";

interface Approval extends Pick<CloudLoginDeps, "now" | "wait"> {
  homeProject: string;
  monotonic?: () => number;
  origin: string;
  project: string;
  signingPublicKey?: string | undefined;
  deviceKeyId: string;
  folder: string;
  address: string;
  port: number;
  background: boolean;
  signal: AbortSignal;
  pending?: (seconds: number) => void;
  progress: (line: string) => void;
  fetch?: CloudFetch;
}
const invalid = "The sign-in service sent an invalid reply";
function refuse(reason: string): never {
  throw new ForgeFailure({
    code: "HOME_START_REFUSED",
    message: reason + ". The Home was not started.",
    retry: "never",
    repair:
      "Check the service and request a new approval with serve up --approve.",
  });
}
function serviceRefusal(code: string) {
  if (code === "rate_limited")
    refuse("The sign-in service received too many requests. Try again later");
  if (code === "capacity_exceeded")
    refuse("The sign-in service is full. Try again later");
  if (code === "AUTH_CONFIG_UNAVAILABLE" || code === "issuance_failed")
    refuse("Sign-in is not set up at the service");
  if (code === "unavailable") refuse("The sign-in service is unreachable");
}
export async function approveHomeStart(input: Approval): Promise<{
  origin: string;
  project: string;
  ownerPrincipalId: string;
  signingPublicKey: string;
  nonce: string;
  expiresAt: number;
}> {
  const {
    signal,
    progress,
    now = Date.now,
    monotonic = () => Math.floor(performance.now()),
    folder,
    address,
    port,
    background,
    deviceKeyId,
    signingPublicKey: pinnedKey,
  } = input;
  try {
    signal.throwIfAborted();
    const { origin, project } = input;
    try {
      validateOrigin(origin);
    } catch {
      return refuse("The sign-in service address is invalid");
    }
    try {
      validateProject(project);
    } catch {
      return refuse("The sign-in project name is invalid");
    }
    const target = { origin, project };
    const fields = {
      kind: "serve.up" as const,
      project: input.homeProject,
      address,
      port,
      background,
      deviceKeyId,
      nonce: randomBytes(32).toString("hex"),
      folderLabel:
        folder
          .replace(/[/\\]+$/, "")
          .split(/[/\\]/)
          .at(-1) ?? "",
    };
    if (!absoluteHomeFolder(folder)) {
      const name = fields.folderLabel.replace(/[\p{Cc}\p{Cf}]/gu, "");
      return refuse("The Home folder " + name + " must be an absolute path");
    }
    const action = parseHomeStart({
      ...fields,
      argsHash: await homeStartHash(fields, folder),
    });
    if (!action) return refuse("The Home start arguments are invalid");
    const http = createCloudHttp({
      ...target,
      ...(input.fetch ? { fetch: input.fetch } : {}),
    });
    const started = await http.loginStart(
      deviceKeyId,
      signal,
      undefined,
      undefined,
      deviceKeyId,
      action,
    );
    if (started.kind === "refused") {
      if (
        ["unsupported", "INPUT_INVALID", "UNKNOWN_COMMAND"].includes(
          started.error,
        )
      )
        return refuse("The sign-in service does not support starting a Home");
      serviceRefusal(started.error);
      return refuse(invalid);
    }
    const { challenge } = started;
    const deadline = monotonic() + challenge.expiresIn * 1000;
    const scope = challenge.scope;
    const signingPublicKey =
      scope && typeof scope === "object" && "signingPublicKey" in scope
        ? scope.signingPublicKey
        : undefined;
    if (!isCanonicalSigningKey(signingPublicKey)) return refuse(invalid);
    if (pinnedKey !== undefined && pinnedKey !== signingPublicKey)
      return refuse(
        "The signing key changed. Only a person at a normal terminal can change it. See docs/serve.md",
      );
    const key = await crypto.subtle.importKey(
      "raw",
      Buffer.from(signingPublicKey, "base64url"),
      "Ed25519",
      false,
      ["verify"],
    );
    signal.throwIfAborted();
    progress(
      `Start Home for ${input.homeProject} in ${action.folderLabel} at ${address} port ${port} (${background ? "background" : "foreground"})`,
    );
    progress(
      `Machine key: ${deviceKeyId.slice(0, 16).match(/.{4}/g)?.join(" ")}`,
    );
    if (pinnedKey === undefined)
      progress(
        `Signing key SHA-256 fingerprint: ${signingKeyFingerprint(signingPublicKey)}`,
      );
    if (pinnedKey === undefined)
      progress(
        `First approval: this machine will belong to the Forge account that approves at ${origin}.`,
      );
    progress(approvalLink(target, challenge));
    progress(
      `Code: ${challenge.userCode} (wait up to ${challenge.expiresIn} seconds)`,
    );
    input.pending?.(challenge.expiresIn);
    const raw = await pollForCredential(
      { ...input, now: monotonic },
      http,
      challenge,
      signal,
      deadline,
      true,
      serviceRefusal,
    );
    const decoded = decodeStartGrant(raw);
    if (!decoded) return refuse(invalid);
    const ownerPrincipalId = decoded.grant.ownerPrincipalId;
    if (
      /[\p{Cc}\p{Cf}]/u.test(ownerPrincipalId) ||
      !(await verifyStartGrant(
        raw,
        key,
        {
          ...action,
          origin,
          serviceProject: project,
          ownerPrincipalId,
        },
        now(),
        (seconds) =>
          refuse(
            "The clocks differ by about " +
              seconds +
              " seconds. Synchronize them and retry",
          ),
        () =>
          refuse(
            "The approval expired. Request a new approval with serve up --approve",
          ),
      ))
    )
      return refuse(invalid);
    signal.throwIfAborted();
    if (monotonic() >= deadline) return refuse("The approval expired");
    return {
      ...target,
      ownerPrincipalId,
      signingPublicKey,
      nonce: action.nonce,
      expiresAt: decoded.grant.expiresAt,
    };
  } catch (error) {
    const code = error instanceof ForgeFailure ? error.error.code : undefined;
    if (signal.aborted || code === "INVOCATION_CANCELLED")
      return refuse("Approval was cancelled");
    if (code === "HOME_START_REFUSED") throw error;
    if (code === "LOGIN_DENIED") return refuse("The owner denied approval");
    if (code === "LOGIN_EXPIRED") return refuse("The approval expired");
    return refuse(
      isCloudConnectionFailure(error)
        ? "The sign-in service is unreachable"
        : invalid,
    );
  }
}
