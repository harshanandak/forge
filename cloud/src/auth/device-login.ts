import {
  parseHomeStart,
  type HomeStart,
} from "../../../src/contract/home-start.ts";
import type {
  IdentityClaims,
  VerifiedIdentity,
} from "../../../src/ports/identity.ts";
import { isVerifiedIdentity } from "../../../src/ports/identity-mint.ts";
import { same, sha256 as hash } from "../tokens.ts";
import { storageFailure } from "../storage-failure.ts";

export interface DeviceInfo {
  readonly label: string;
  readonly deviceKeyId?: string;
  readonly session?: string;
  readonly fanout?: true;
}
export interface DeviceChallenge {
  readonly device_code: string;
  readonly user_code: string;
  readonly expires_in: number;
  readonly interval: number;
}
export type LoginError =
  | "authorization_pending"
  | "slow_down"
  | "expired_token"
  | "access_denied"
  | "invalid_grant"
  | "invalid_user_code"
  | "rate_limited"
  | "capacity_exceeded"
  | "issuance_failed"
  | "unavailable";
export type LoginRefusal = {
  readonly ok: false;
  readonly error: LoginError;
  readonly interval?: number;
  readonly message?: string;
};
export type LoginDecision = { readonly ok: true } | LoginRefusal;
export type LoginResult =
  | { readonly ok: true; readonly credential: string }
  | { readonly ok: true; readonly grant: string }
  | LoginRefusal;
export interface ChallengeRecord {
  purpose?: { action: HomeStart; createdAt: number };
  id?: string;
  deviceHash: string;
  userHash: string;
  deviceInfo: DeviceInfo;
  expiresAt: number;
  interval: number;
  nextPoll: number;
  status: "pending" | "approved" | "denied" | "consumed";
  identity?: IdentityClaims;
  challengeMac?: string;
  approvalMac?: string;
}
export interface ChallengeState {
  challenges: ChallengeRecord[];
  attempts: Record<string, { failed: number; resetAt: number }>;
}
/**
 * Run the callback as one atomic conditional update of shared storage, including
 * its reads, status predicates, attempt counter and writes. Commit only on return;
 * roll back on throw. No await or external side effect is allowed in the callback.
 * Adapters MUST use a backing-store transaction or conditional write that holds
 * across Worker instances. An in-process lock does not satisfy this contract.
 */
export interface ChallengeStore {
  conditionalUpdate<T>(operation: (state: ChallengeState) => T): T;
}
export interface DeviceLoginOptions {
  readonly store: ChallengeStore;
  readonly project: string;
  readonly incarnation?: string;
  /** Maximum unexpired pending or approved records per store; defaults to 1,024. */
  readonly maxLiveChallenges?: number;
  readonly now: () => number;
  readonly random: (length: number) => Uint8Array;
  /** Shared HMAC-SHA-256 key supplied by composition; never persisted here. */
  readonly userCodeKey: Parameters<typeof crypto.subtle.sign>[1];
  readonly homeStart?: {
    isOwner: (identity: IdentityClaims, action: HomeStart) => boolean;
    grant: (identity: IdentityClaims, action: HomeStart) => Promise<string>;
  };
  readonly issue: (
    identity: IdentityClaims,
    device: DeviceInfo,
  ) => Promise<string>;
}
export interface DeviceLogin {
  start(device: DeviceInfo, action?: HomeStart): Promise<DeviceChallenge>;
  approve(code: string, identity: VerifiedIdentity): Promise<LoginDecision>;
  deny(code: string, identity: VerifiedIdentity): Promise<LoginDecision>;
  poll(code: string): Promise<LoginResult>;
}
export class DeviceLoginFailure extends Error {
  readonly code: LoginError;
  constructor(code: LoginError) {
    super("Device login could not complete");
    this.name = "DeviceLoginFailure";
    this.code = code;
  }
}
const ALPHABET = "BCDFGHJKLMNPQRSTVWXYZ";
const LIFETIME = 900;
const INTERVAL = 5;
const ATTEMPTS = 5;
const WINDOW_MS = 60_000;
const CHALLENGE_MAC_DOMAIN = "forge/device-login/challenge/v1\0";
const APPROVAL_MAC_DOMAIN = "forge/device-login/approval/v1\0";

type ChallengeTuple = readonly [
  string,
  string | null,
  string,
  string,
  string,
  string,
  string | null,
  boolean,
  number,
  ...string[],
];
type ApprovalTuple = readonly [
  ...ChallengeTuple,
  string,
  string,
  string,
  number,
  number,
];

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const isPlainIdentity = (value: unknown): value is IdentityClaims => {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.issuer === "string" &&
    typeof r.subject === "string" &&
    typeof r.audience === "string" &&
    Number.isFinite(r.expiresAt) &&
    Number.isFinite(r.authenticatedAt)
  );
};

const copyDevice = (info: DeviceInfo): DeviceInfo => ({
  label: info.label,
  ...(info.deviceKeyId === undefined ? {} : { deviceKeyId: info.deviceKeyId }),
  ...(typeof info.session === "string" ? { session: info.session } : {}),
  ...(info.fanout === true ? { fanout: true as const } : {}),
});

const challengeTupleOf = (
  project: string,
  incarnation: string | null,
  record: Pick<
    ChallengeRecord,
    "id" | "deviceHash" | "userHash" | "deviceInfo" | "expiresAt" | "purpose"
  >,
): ChallengeTuple | undefined => {
  const extra: string[] = [];
  if (record.purpose !== undefined) {
    const a = parseHomeStart(record.purpose?.action);
    if (
      !a ||
      !Number.isSafeInteger(record.purpose.createdAt) ||
      Object.keys(record.purpose).length !== 2
    )
      return;
    extra.push(
      JSON.stringify(
        ["serve.up", record.purpose.createdAt, a],
        Object.keys(a).sort(),
      ),
    );
  }
  return typeof record.id === "string" && record.id.length > 0
    ? [
        project,
        incarnation,
        record.id,
        record.deviceHash,
        record.userHash,
        record.deviceInfo.deviceKeyId === undefined
          ? record.deviceInfo.label
          : JSON.stringify([
              record.deviceInfo.label,
              record.deviceInfo.deviceKeyId,
            ]),
        typeof record.deviceInfo.session === "string"
          ? record.deviceInfo.session
          : null,
        record.deviceInfo.fanout === true,
        record.expiresAt,
        ...extra,
      ]
    : undefined;
};

const approvalTupleOf = (
  challenge: ChallengeTuple,
  identity: IdentityClaims,
): ApprovalTuple => {
  const c = identityClaims(identity);
  return [
    ...challenge,
    c.issuer,
    c.subject,
    c.audience,
    c.expiresAt,
    c.authenticatedAt,
  ];
};

const sameTuple = <T extends readonly (string | number | boolean | null)[]>(
  a: T,
  b: T,
): boolean =>
  a.length === b.length &&
  a.every((v, i) =>
    typeof v === "string" && typeof b[i] === "string"
      ? same(v, b[i])
      : v === b[i],
  );

async function signMac(
  key: Parameters<typeof crypto.subtle.sign>[1],
  domain: string,
  tuple: readonly (string | number | boolean | null)[],
): Promise<string> {
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(domain + JSON.stringify(tuple)),
  );
  return hex(new Uint8Array(sig));
}

const refuse = (error: LoginError, interval?: number): LoginRefusal =>
  interval === undefined
    ? { ok: false, error }
    : { ok: false, error, interval };
const pollDenied = (home: boolean): LoginRefusal =>
  home
    ? {
        ...refuse("access_denied"),
        message:
          "Home start denied. Request a new approval with serve up --approve.",
      }
    : refuse("access_denied");
/** Copy only authenticated claims; provider credentials cannot follow extra fields. */
function identityClaims(identity: IdentityClaims): IdentityClaims {
  const { issuer, subject, audience, expiresAt, authenticatedAt } = identity;
  return Object.freeze({
    issuer,
    subject,
    audience,
    expiresAt,
    authenticatedAt,
  });
}

/** The keyed hash of a user code, as the engine stores it; the browser preview uses the same one. */
export async function userCodeHash(
  key: Parameters<typeof crypto.subtle.sign>[1],
  code: string,
): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode("forge/device-login/user-code/v1\0" + code),
  );
  return hex(new Uint8Array(signature));
}

function expired(record: ChallengeRecord, time: number) {
  if (
    Number.isFinite(time) &&
    time < record.expiresAt &&
    (!record.purpose ||
      (time >= record.purpose.createdAt &&
        time >= (record.identity?.authenticatedAt ?? 0)))
  )
    return false;
  if (record.purpose) record.status = "consumed";
  return true;
}
export function createDeviceLogin(options: DeviceLoginOptions): DeviceLogin {
  const { store, now, random, issue, userCodeKey, project } = options;
  const home = options.homeStart;
  const incarnation = options.incarnation ?? null;
  if (typeof project !== "string" || project.length === 0)
    throw new DeviceLoginFailure("unavailable");
  if (
    incarnation !== null &&
    (typeof incarnation !== "string" || incarnation.length === 0)
  )
    throw new DeviceLoginFailure("unavailable");
  const maxLiveChallenges = options.maxLiveChallenges ?? 1_024;
  if (!Number.isSafeInteger(maxLiveChallenges) || maxLiveChallenges < 1)
    throw new DeviceLoginFailure("unavailable");
  const algorithm = userCodeKey.algorithm as {
    name: string;
    hash: { name: string };
    length: number;
  };
  if (
    userCodeKey.type !== "secret" ||
    algorithm.name !== "HMAC" ||
    algorithm.hash.name !== "SHA-256" ||
    algorithm.length < 256 ||
    !userCodeKey.usages.includes("sign")
  )
    throw new DeviceLoginFailure("unavailable");
  const keyedUserHash = (code: string) => userCodeHash(userCodeKey, code);
  function bytes(length: number): Uint8Array {
    const value = random(length);
    if (value.length !== length) throw new DeviceLoginFailure("unavailable");
    return value;
  }
  function userCode(): string {
    let code = "";
    // Rejection sampling avoids modulo bias; bad entropy cannot loop forever.
    for (let batch = 0; batch < 16 && code.length < 8; batch++) {
      for (const byte of bytes(8)) {
        if (byte < 256 - (256 % ALPHABET.length) && code.length < 8)
          code += ALPHABET[byte % ALPHABET.length];
      }
    }
    if (code.length !== 8) throw new DeviceLoginFailure("unavailable");
    return code.slice(0, 4) + "-" + code.slice(4);
  }
  async function decide(
    code: string,
    identity: VerifiedIdentity,
    approve: boolean,
  ): Promise<LoginDecision> {
    const presented = await keyedUserHash(code);
    const first = store.conditionalUpdate((state) => {
      const time = now();
      if (
        !isVerifiedIdentity(identity) ||
        !Number.isFinite(time) ||
        !Number.isFinite(identity.expiresAt) ||
        time >= identity.expiresAt ||
        !identity.issuer ||
        !identity.subject ||
        identity.agent !== undefined
      )
        return refuse("access_denied");
      const principal = JSON.stringify([identity.issuer, identity.subject]);
      const budget = state.attempts[principal];
      if (
        budget !== undefined &&
        time < budget.resetAt &&
        budget.failed >= ATTEMPTS
      )
        return refuse("rate_limited");
      const record = state.challenges.find((row) =>
        same(row.userHash, presented),
      );
      if (record === undefined) {
        state.attempts[principal] = {
          failed:
            budget !== undefined && time < budget.resetAt
              ? budget.failed + 1
              : 1,
          resetAt:
            budget !== undefined && time < budget.resetAt
              ? budget.resetAt
              : time + WINDOW_MS,
        };
        return refuse("invalid_user_code");
      }
      if (record.status !== "pending") return refuse("invalid_user_code");
      if (expired(record, time)) return refuse("expired_token");
      if (!approve) {
        record.status = "denied";
        return { ok: true as const, challenge: undefined };
      }
      if (
        record.purpose &&
        (!(identity.authenticatedAt > record.purpose.createdAt) ||
          identity.authenticatedAt > time ||
          home?.isOwner(identity, { ...record.purpose.action }) !== true)
      )
        return refuse("access_denied");
      const claims = identityClaims(identity);
      const challenge = challengeTupleOf(project, incarnation, record);
      if (challenge === undefined || typeof record.challengeMac !== "string")
        return refuse("invalid_user_code");
      return {
        ok: true as const,
        challenge,
        challengeMac: record.challengeMac,
        claims,
      };
    });
    if (!first.ok || first.challenge === undefined) return first;
    const expectedChallenge = await signMac(
      userCodeKey,
      CHALLENGE_MAC_DOMAIN,
      first.challenge,
    );
    if (!same(first.challengeMac, expectedChallenge))
      return refuse("invalid_user_code");
    const mac = await signMac(
      userCodeKey,
      APPROVAL_MAC_DOMAIN,
      approvalTupleOf(first.challenge, first.claims),
    );
    const { challenge, challengeMac, claims } = first;
    return store.conditionalUpdate((state) => {
      const time = now();
      if (!Number.isFinite(time) || time >= claims.expiresAt)
        return refuse("access_denied");
      const principal = JSON.stringify([claims.issuer, claims.subject]);
      const budget = state.attempts[principal];
      if (
        budget !== undefined &&
        time < budget.resetAt &&
        budget.failed >= ATTEMPTS
      )
        return refuse("rate_limited");
      const record = state.challenges.find((row) =>
        same(row.userHash, presented),
      );
      if (record === undefined || record.status !== "pending")
        return refuse("invalid_user_code");
      if (expired(record, time)) return refuse("expired_token");
      const current = challengeTupleOf(project, incarnation, record);
      if (
        current === undefined ||
        typeof record.challengeMac !== "string" ||
        !same(record.challengeMac, challengeMac) ||
        !sameTuple(current, challenge)
      )
        return refuse("invalid_user_code");
      record.status = "approved";
      record.identity = claims;
      record.approvalMac = mac;
      return { ok: true };
    });
  }
  const login: DeviceLogin = {
    async start(device, input) {
      const action = parseHomeStart(input);
      if (
        input !== undefined &&
        (!action ||
          !home?.grant ||
          (device.deviceKeyId !== undefined &&
            device.deviceKeyId !== action.deviceKeyId))
      )
        throw new DeviceLoginFailure("unavailable");
      for (let attempt = 0; attempt < 16; attempt++) {
        const device_code = btoa(String.fromCharCode(...bytes(32)))
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replaceAll("=", "");
        const user_code = userCode();
        const id = hex(bytes(16));
        const deviceInfo = copyDevice(device);
        const createdAt = now();
        if (!Number.isFinite(createdAt))
          throw new DeviceLoginFailure("unavailable");
        const purpose = action ? { purpose: { action, createdAt } } : {};
        const expiresAt = createdAt + LIFETIME * 1_000;
        const [deviceHash, userHash] = await Promise.all([
          hash(device_code),
          keyedUserHash(user_code),
        ]);
        const challenge = challengeTupleOf(project, incarnation, {
          ...purpose,
          id,
          deviceHash,
          userHash,
          deviceInfo,
          expiresAt,
        })!;
        const challengeMac = await signMac(
          userCodeKey,
          CHALLENGE_MAC_DOMAIN,
          challenge,
        );
        const inserted = store.conditionalUpdate((state) => {
          const time = now();
          if (!Number.isFinite(time))
            throw new DeviceLoginFailure("unavailable");
          if (time >= expiresAt) return false;
          state.challenges = state.challenges.filter(
            (row) =>
              (row.status === "pending" || row.status === "approved") &&
              time < row.expiresAt,
          );
          if (state.challenges.length >= maxLiveChallenges)
            return "capacity_exceeded" as const;
          if (
            state.challenges.some(
              (row) =>
                same(row.deviceHash, deviceHash) ||
                same(row.userHash, userHash),
            )
          )
            return false;
          state.challenges.push({
            ...purpose,
            id,
            deviceHash,
            userHash,
            deviceInfo,
            expiresAt,
            interval: INTERVAL,
            nextPoll: time,
            status: "pending",
            challengeMac,
          });
          return true;
        });
        if (inserted === "capacity_exceeded")
          throw new DeviceLoginFailure("capacity_exceeded");
        if (inserted)
          return {
            device_code,
            user_code,
            expires_in: LIFETIME,
            interval: INTERVAL,
          };
      }
      throw new DeviceLoginFailure("unavailable");
    },
    approve: (code, identity) => decide(code, identity, true),
    deny: (code, identity) => decide(code, identity, false),
    async poll(code) {
      const deviceHash = await hash(code);
      const approved = (
        state: ChallengeState,
        advancePoll: boolean,
      ):
        | {
            ok: true;
            record: ChallengeRecord;
            time: number;
            snapshot: ApprovalTuple;
            identity: IdentityClaims;
          }
        | LoginRefusal => {
        const record = state.challenges.find((row) =>
          same(row.deviceHash, deviceHash),
        );
        if (record === undefined || record.status === "consumed")
          return refuse("invalid_grant");
        const time = now();
        if (expired(record, time)) return refuse("expired_token");
        if (record.status === "denied") return pollDenied(!!record.purpose);
        if (time < record.nextPoll) {
          record.interval += 5;
          record.nextPoll = time + record.interval * 1_000;
          return refuse("slow_down", record.interval);
        }
        if (record.status === "pending") {
          if (advancePoll) record.nextPoll = time + record.interval * 1_000;
          return refuse("authorization_pending");
        }
        const identity = isPlainIdentity(record.identity)
          ? identityClaims(record.identity)
          : undefined;
        const challenge = challengeTupleOf(project, incarnation, record);
        const snapshot =
          identity && challenge
            ? approvalTupleOf(challenge, identity)
            : undefined;
        if (
          identity === undefined ||
          snapshot === undefined ||
          typeof record.approvalMac !== "string"
        )
          return pollDenied(!!record.purpose);
        return { ok: true, record, time, snapshot, identity };
      };
      const first = store.conditionalUpdate((state) => {
        const checked = approved(state, true);
        return checked.ok
          ? {
              ok: true as const,
              home: !!checked.record.purpose,
              approvalMac: checked.record.approvalMac!,
              snapshot: checked.snapshot,
            }
          : checked;
      });
      if (!first.ok) return first;
      const expected = await signMac(
        userCodeKey,
        APPROVAL_MAC_DOMAIN,
        first.snapshot,
      );
      if (!same(first.approvalMac, expected)) return pollDenied(first.home);
      const result = store.conditionalUpdate((state) => {
        const checked = approved(state, false);
        if (!checked.ok) return checked;
        if (
          !same(checked.record.approvalMac!, first.approvalMac) ||
          !sameTuple(checked.snapshot, first.snapshot)
        )
          return pollDenied(first.home);
        checked.record.nextPoll =
          checked.time + checked.record.interval * 1_000;
        checked.record.status = "consumed";
        return {
          ok: true as const,
          action: checked.record.purpose?.action,
          identity: checked.identity,
          device: copyDevice(checked.record.deviceInfo),
        };
      });
      if (!result.ok) return result;
      try {
        if (result.action) {
          if (home?.isOwner?.(result.identity, { ...result.action }) !== true)
            return pollDenied(true);
          return {
            ok: true,
            grant: await home.grant(result.identity, result.action),
          };
        }
        return {
          ok: true,
          credential: await issue(result.identity, result.device),
        };
      } catch (error) {
        const refusal = storageFailure(error);
        if (refusal) throw refusal;
        if (result.action)
          return {
            ...refuse("issuance_failed"),
            message: "Request a new Home approval with serve up --approve.",
          };
        return refuse("issuance_failed");
      }
    },
  };
  return {
    start: (device, action) =>
      login.start(device, action).catch((error: unknown) => {
        const refusal = storageFailure(error);
        if (refusal) throw refusal;
        throw new DeviceLoginFailure(
          error instanceof DeviceLoginFailure &&
            error.code === "capacity_exceeded"
            ? "capacity_exceeded"
            : "unavailable",
        );
      }),
    approve: (code, identity) =>
      login.approve(code, identity).catch((error: unknown) => {
        const refusal = storageFailure(error);
        if (refusal) throw refusal;
        return refuse("unavailable");
      }),
    deny: (code, identity) =>
      login.deny(code, identity).catch((error: unknown) => {
        const refusal = storageFailure(error);
        if (refusal) throw refusal;
        return refuse("unavailable");
      }),
    poll: (code) =>
      login.poll(code).catch((error: unknown) => {
        const refusal = storageFailure(error);
        if (refusal) throw refusal;
        return refuse("unavailable");
      }),
  };
}
