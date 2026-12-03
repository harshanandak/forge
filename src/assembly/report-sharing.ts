import { randomUUID } from "node:crypto";
import type { StateOwner } from "../core/state/index.ts";
import { digest, refuse, type OwnerApproval } from "../core/trust/index.ts";
import type { BatchEntry } from "../ports/state.ts";
import { record } from "../surface/dispatch.ts";
import { consumeSharingApproval } from "./approval.ts";
import { REPORT_ACTOR } from "./reports.ts";
import type { LocalState } from "./state.ts";

export const SHARING_NAMESPACE = "~builtin/forge-report-sharing-v1";
const ORIGIN = "https://field-reports.invalid";
export const SHARING_POLICY_VERSION = 2;
const DAY_MS = 86_400_000;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export type ShareInput = { mode: "on" | "off"; approval?: unknown };
type Install = { id: string; day: number };

interface SharingState {
  enabled: boolean;
  confirmation: "attended-code" | null;
  consentAt: number | null;
  revision: number;
  identity: ReturnType<StateOwner["get"]>;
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

export function validSharingId(id: unknown): id is string {
  return typeof id === "string" && id.length === 36 && UUID.test(id);
}

export function currentSharing(
  owner: StateOwner | undefined,
  records: ReturnType<StateOwner["list"]> | undefined = owner?.list(
    SHARING_NAMESPACE,
  ),
): SharingState {
  const policy = records?.find(({ key }) => key === "policy");
  const identity = records?.find(({ key }) => key === "identity");
  const fields = record(policy?.value);
  const id = record(identity?.value);
  const consentAt = fields?.consentAt;
  const enabled =
    fields?.enabled === true &&
    fields.policyVersion === SHARING_POLICY_VERSION &&
    fields.confirmation === "attended-code" &&
    fields.origin === ORIGIN &&
    typeof consentAt === "number" &&
    Number.isInteger(sharingDay(consentAt)) &&
    typeof fields.consentDigest === "string" &&
    /^sha256:[a-f0-9]{64}$/u.test(fields.consentDigest) &&
    Object.keys(fields).length === 6;
  const install =
    validSharingId(id?.id) && validSharingDay(id?.day)
      ? { id: id.id, day: id.day }
      : undefined;
  return {
    enabled: enabled && install !== undefined,
    confirmation: enabled && install !== undefined ? "attended-code" : null,
    consentAt: enabled && install !== undefined ? consentAt : null,
    revision: policy?.revision ?? 0,
    identity,
    install,
  };
}

export function sharingIdentity(day: number, install?: Install): Install {
  if (!Number.isInteger(day))
    refuse("UNAVAILABLE", "The device clock is invalid.");
  return install && day - install.day < 30
    ? install
    : { id: randomUUID(), day };
}

export async function prepareReportSharing(
  state: LocalState,
  device: string,
  op: string,
  input: ShareInput,
  signal: AbortSignal,
): Promise<PreparedSharing> {
  const reader = await state.acquire(false, signal);
  let revision: number;
  try {
    revision = currentSharing(reader.value).revision;
  } finally {
    await reader.close();
  }
  const enabled = input.mode === "on";
  const binding = {
    device: digest(device),
    mode: input.mode,
    policyVersion: SHARING_POLICY_VERSION,
    revision,
    origin: ORIGIN,
  };
  const ask = enabled
    ? `Enable device field report sharing at revision ${revision}? Forge records daily counts grouped by report fingerprint and keeps fixed fields about the report type, operation, error code, Forge version, harness and OS. Sharing sends these counts and fields, fixed public report lines and a random install ID to ${ORIGIN}. The ID rotates every 30 UTC days.`
    : `Disable device field report sharing for ${ORIGIN} at revision ${revision} and discard its pending observations?`;
  return {
    binding,
    ask,
    async apply(proof: OwnerApproval) {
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
        const policy: BatchEntry = {
          key: "policy",
          expectRevision: revision,
          value: {
            enabled,
            policyVersion: SHARING_POLICY_VERSION,
            origin: ORIGIN,
            consentAt: now,
            consentDigest,
            ...(enabled ? { confirmation: "attended-code" } : {}),
          },
        };
        owner.putMany(SHARING_NAMESPACE, [policy], REPORT_ACTOR, {
          appendEntries: () => {
            const current = currentSharing(owner);
            const writes: BatchEntry[] = [];
            if (!enabled || !current.enabled) {
              if (enabled || current.identity)
                writes.push({
                  key: "identity",
                  expectRevision: current.identity?.revision ?? 0,
                  value: enabled ? sharingIdentity(sharingDay(now)) : null,
                });
              const pending = owner.get(SHARING_NAMESPACE, "pending");
              if (!enabled || pending)
                writes.push({
                  key: "pending",
                  expectRevision: pending?.revision ?? 0,
                  value: null,
                });
            }
            return writes;
          },
        });

        return { enabled, revision: revision + 1 };
      } finally {
        await writer.close();
      }
    },
  };
}
