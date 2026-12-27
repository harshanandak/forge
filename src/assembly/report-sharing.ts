import { createHmac, randomBytes } from "node:crypto";
import type { StateOwner } from "../core/state/index.ts";
import { digest, refuse, type OwnerApproval } from "../core/trust/index.ts";
import type { BatchEntry } from "../ports/state.ts";
import { record } from "../surface/dispatch.ts";
import { consumeSharingApproval, signedEvidence } from "./approval.ts";
import {
  SHARING_CLOCK_KEY,
  sharingClockValue,
} from "./report-sharing-clock.ts";
import { REPORT_ACTOR } from "./reports.ts";
import type { LocalState } from "./state.ts";

export const SHARING_NAMESPACE = "~builtin/forge-report-sharing-v2";
export const SHARING_ORIGIN = "https://field-reports.invalid";
export const SHARING_POLICY_VERSION = 2;
export const LEGACY_MARKER_KEY = "legacy-marker";

export interface LegacyMarker {
  version: 1;
  wasEnabled: boolean;
  reconfirmRevision: number;
}

export function parseLegacyMarker(value: unknown): LegacyMarker | undefined {
  const fields = record(value);
  if (
    !fields ||
    Object.keys(fields).length !== 3 ||
    fields.version !== 1 ||
    typeof fields.wasEnabled !== "boolean" ||
    typeof fields.reconfirmRevision !== "number" ||
    !Number.isSafeInteger(fields.reconfirmRevision) ||
    fields.reconfirmRevision < 0
  )
    return undefined;
  return {
    version: 1,
    wasEnabled: fields.wasEnabled,
    reconfirmRevision: fields.reconfirmRevision,
  };
}
const DAY_MS = 86_400_000;
const INSTALL_ID_DOMAIN = "forge.field-reports.install/1";
const FINGERPRINT_KEY_DOMAIN = "forge.field-reports.fingerprint/1";

export type ShareInput = { mode: "on" | "off"; approval?: unknown };
type Install = { secret: string; epoch: number; startDay: number };

interface SharingState {
  enabled: boolean;
  confirmation: "attended-code" | "signed" | null;
  consentAt: number | null;
  revision: number;
  install: Install | undefined;
}

interface PreparedSharing {
  binding: Readonly<Record<string, unknown>>;
  ask: string;
  apply(proof: OwnerApproval): Promise<{ enabled: boolean; revision: number }>;
}

export function sharingDay(now: number): number {
  return now >= 0 && now < Date.UTC(10_000, 0, 1)
    ? Math.floor(now / DAY_MS)
    : NaN;
}

export function sharingTimestamp(day: number): string {
  return new Date(day * DAY_MS).toISOString();
}

export function validSharingDay(day: unknown): day is number {
  return (
    typeof day === "number" &&
    Number.isInteger(day) &&
    sharingDay(day * DAY_MS) === day
  );
}

export function currentSharing(owner: StateOwner | undefined): SharingState {
  const policy = owner?.get(SHARING_NAMESPACE, "policy");
  const revision = policy?.revision ?? 0;
  const fields = record(policy?.value);
  const consentAt = fields?.consentAt;
  const enabled =
    fields?.enabled === true &&
    fields.policyVersion === SHARING_POLICY_VERSION &&
    (fields.confirmation === "attended-code" ||
      fields.confirmation === "signed") &&
    fields.origin === SHARING_ORIGIN &&
    typeof consentAt === "number" &&
    Number.isInteger(sharingDay(consentAt)) &&
    typeof fields.consentDigest === "string" &&
    /^sha256:[a-f0-9]{64}$/u.test(fields.consentDigest) &&
    Object.keys(fields).length === 6;
  const marker = owner?.get(SHARING_NAMESPACE, LEGACY_MARKER_KEY);
  const parsedMarker =
    marker === undefined ? undefined : parseLegacyMarker(marker.value);
  const markerBlocks =
    marker !== undefined &&
    (parsedMarker === undefined || revision <= parsedMarker.reconfirmRevision);
  const slot =
    enabled && !markerBlocks
      ? owner?.getPrivate(SHARING_NAMESPACE, "identity")
      : undefined;
  const identity = record(slot?.value);
  const secret = identity?.secret;
  const startDay = identity?.startDay;
  if (
    enabled &&
    !markerBlocks &&
    slot?.epoch === revision &&
    typeof secret === "string" &&
    secret.length === 43 &&
    Buffer.from(secret, "base64url").toString("base64url") === secret &&
    validSharingDay(startDay) &&
    startDay === sharingDay(consentAt) &&
    identity &&
    Object.keys(identity).length === 2
  )
    return {
      enabled: true,
      confirmation:
        fields.confirmation === "signed" ? "signed" : "attended-code",
      consentAt,
      revision,
      install: { secret, epoch: revision, startDay },
    };
  return {
    enabled: false,
    confirmation: null,
    consentAt: null,
    revision,
    install: undefined,
  };
}

function sharingWindowMac(
  install: Install,
  day: number,
  domain: string,
): Buffer {
  const window = Math.floor((day - install.startDay) / 30);
  return createHmac("sha256", Buffer.from(install.secret, "base64url"))
    .update(`${domain}|${install.epoch}|${window}`)
    .digest();
}

export function wireFingerprinter(install: Install, day: number) {
  const key = sharingWindowMac(install, day, FINGERPRINT_KEY_DOMAIN);
  return (fingerprint: string): string =>
    `fp1:${createHmac("sha256", key).update(fingerprint).digest("hex")}`;
}

export function wireInstallId(install: Install, day: number): string {
  const bytes = sharingWindowMac(install, day, INSTALL_ID_DOMAIN);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex", 0, 16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export async function prepareReportSharing(
  state: LocalState,
  device: string,
  op: string,
  input: ShareInput,
  signal: AbortSignal,
): Promise<PreparedSharing> {
  const enabled = input.mode === "on";
  const reader = await state.acquire(false, signal);
  let expectRevision: number;
  let revision: number;
  try {
    const owner = reader.value;
    expectRevision = owner?.get(SHARING_NAMESPACE, "policy")?.revision ?? 0;
    revision =
      enabled && expectRevision === 0
        ? (owner?.history(SHARING_NAMESPACE, { key: "policy", limit: 1 })[0]
            ?.revision ?? 0)
        : expectRevision;
  } finally {
    await reader.close();
  }
  const binding = {
    device: digest(device),
    namespace: SHARING_NAMESPACE,
    mode: input.mode,
    policyVersion: SHARING_POLICY_VERSION,
    revision,
    origin: SHARING_ORIGIN,
  };
  const ask = enabled
    ? `Enable device field report sharing at revision ${revision}? Forge records daily counts grouped by report fingerprint, daily counts of built-in operations, and keeps fixed fields about the report type, operation, error code, Forge version, harness and OS. Sharing sends these counts and fields, fixed public report lines and an install ID to ${SHARING_ORIGIN}. The ID is derived for this consent and rotates every 30 UTC days.`
    : `Disable device field report sharing for ${SHARING_ORIGIN} at revision ${revision} and discard its pending observations and operation counts?`;
  return {
    binding,
    ask,
    async apply(proof: OwnerApproval) {
      const confirmation = signedEvidence(proof) ? "signed" : "attended-code";
      const consentDigest = consumeSharingApproval(proof, op, binding, enabled);
      if (consentDigest === undefined)
        refuse(
          "APPROVAL_REQUIRED",
          "The owner approval does not match this sharing policy.",
        );
      const writer = await state.acquire(true, signal);
      try {
        signal.throwIfAborted();
        const owner = writer.value!;
        const now = Date.now();
        const startDay = sharingDay(now);
        if (enabled && !Number.isInteger(startDay))
          refuse("UNAVAILABLE", "The device clock is invalid.");
        const epoch = revision + 1;
        const policy: BatchEntry = {
          key: "policy",
          expectRevision,
          value: {
            enabled,
            policyVersion: SHARING_POLICY_VERSION,
            origin: SHARING_ORIGIN,
            consentAt: now,
            consentDigest,
            ...(enabled ? { confirmation } : {}),
          },
        };
        const clock = owner.get(SHARING_NAMESPACE, SHARING_CLOCK_KEY);
        const sender = owner.get(SHARING_NAMESPACE, "sender");
        const entries: BatchEntry[] = [policy];
        if (enabled)
          entries.push({
            key: SHARING_CLOCK_KEY,
            expectRevision: clock?.revision ?? 0,
            value: sharingClockValue(epoch, startDay),
          });
        const [saved] = owner.putMany(
          SHARING_NAMESPACE,
          entries,
          REPORT_ACTOR,
          {
            admit: ([next]) => {
              if (enabled && next?.revision !== epoch)
                refuse(
                  "REVISION_CONFLICT",
                  "The sharing policy history changed.",
                );
            },
            readSet: [
              {
                key: SHARING_CLOCK_KEY,
                expectRevision: clock?.revision ?? 0,
              },
              ...(sender ? [] : [{ key: "sender", expectRevision: 0 }]),
            ],
            removals: [
              ...(enabled || !clock
                ? []
                : [
                    {
                      key: SHARING_CLOCK_KEY,
                      expectRevision: clock.revision,
                    },
                  ]),
              ...(sender
                ? [{ key: "sender", expectRevision: sender.revision }]
                : []),
            ],
            private: [
              {
                key: "identity",
                epoch,
                value: enabled
                  ? { secret: randomBytes(32).toString("base64url"), startDay }
                  : null,
              },
              { key: "pending", epoch, value: null },
              { key: "usage", epoch, value: null },
              { key: "frozen", epoch, value: null },
            ],
          },
        );
        return { enabled, revision: saved!.revision };
      } finally {
        await writer.close();
      }
    },
  };
}
