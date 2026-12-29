import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import { isDigest, isNat } from "./v3-authority.ts";
import { DIRECTORY_PAGES, ROSTER_PAGES } from "./v3-store.ts";

export interface Key {
  readonly id: string;
  readonly bytes: Buffer;
}
export interface Seal {
  readonly scope: string;
  readonly keys: readonly [Key, ...Key[]];
}

export const bounded = (column: string) =>
  `CASE WHEN length(CAST(${column} AS BLOB))=81 THEN ${column} END AS ${column}`;
export const BOUNDED_MAC = bounded("mac");

const SECRET = /^[A-Za-z0-9_-]{43,512}$/;
const ENVELOPE = /^([0-9a-f]{16})\.([0-9a-f]{64})$/;

function keyOf(secret: unknown): Key | undefined {
  if (
    typeof secret !== "string" ||
    !SECRET.test(secret) ||
    secret.length % 4 === 1
  )
    return undefined;
  const bytes = Buffer.from(secret, "base64url");
  return bytes.length < 32
    ? undefined
    : {
        id: createHash("sha256").update(bytes).digest("hex").slice(0, 16),
        bytes,
      };
}

export function ringOf(first: Key, second?: Key): Seal["keys"] | undefined {
  if (!second || second.bytes.equals(first.bytes)) return [first];
  return second.id === first.id ? undefined : [first, second];
}

export function sealKeys(
  current: unknown,
  previous?: unknown,
): Seal["keys"] | undefined {
  const first = keyOf(current);
  const second = previous === undefined ? undefined : keyOf(previous);
  return first && (previous === undefined || second)
    ? ringOf(first, second)
    : undefined;
}

export function sealOf(
  env: Readonly<Record<string, unknown>>,
  id: { toString(): string } | undefined,
): Seal {
  const keys = sealKeys(env.V3_SEAL_KEY, env.V3_SEAL_KEY_PREVIOUS);
  const scope = id?.toString();
  if (!keys || !scope)
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message: "Cloud v3 seal is not configured",
      retry: "never",
    });
  return { scope, keys };
}

const tag = ({ bytes }: Key, parts: readonly unknown[]) =>
  createHmac("sha256", bytes).update(canonicalJson(parts)).digest();

const sealed = ({ keys: [key] }: Seal, parts: readonly unknown[]) =>
  `${key.id}.${tag(key, parts).toString("hex")}`;

function authentic(seal: Seal, parts: readonly unknown[], mac: unknown) {
  const found = typeof mac === "string" ? ENVELOPE.exec(mac) : null;
  const key = found && seal.keys.find(({ id }) => id === found[1]);
  if (!key) return false;
  const expected = tag(key, parts);
  const given = Buffer.from(found[2]!, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const rowParts = (
  { scope }: Seal,
  incarnation: unknown,
  sequence: number,
  body: string,
) => ["forge/v3/commit/1", scope, incarnation, sequence, body];

const rootParts = ({ scope }: Seal, body: string) => [
  "forge/v3/root/1",
  scope,
  body,
];

export const signRow = (
  seal: Seal,
  incarnation: unknown,
  sequence: number,
  body: string,
) => sealed(seal, rowParts(seal, incarnation, sequence, body));

export const verifyRow = (
  seal: Seal,
  incarnation: unknown,
  sequence: unknown,
  body: unknown,
  mac: unknown,
): boolean =>
  typeof body === "string" &&
  typeof sequence === "number" &&
  authentic(seal, rowParts(seal, incarnation, sequence, body), mac);

declare const verified: unique symbol;
export interface Member {
  readonly id: string;
  readonly bytes: number;
  readonly hash: string;
}
export interface Manifest {
  readonly format: string;
  readonly head: number;
  readonly eventWatermark: number;
  readonly recordFloor: number;
  readonly publicDigest: string;
  readonly pages: readonly Member[];
  readonly source: string;
  readonly mac: string;
}
export interface VerifiedManifest {
  readonly [verified]: true;
  readonly head: number;
  readonly eventWatermark: number;
  readonly recordFloor: number;
  readonly publicDigest: string;
  readonly members: readonly Member[];
  readonly transcript: Member;
  readonly transcripts: readonly Member[];
  readonly tombstoneDigest?: string;
  readonly projectIdentity?: string;
}
const issued = new WeakSet<object>();

type UnsignedManifest = Omit<Manifest, "mac"> & { mac?: string };

const manifestParts = ({ mac: _mac, ...manifest }: UnsignedManifest) => [
  "forge/v3/manifest/1",
  manifest,
];

export function signManifest(
  seal: Seal,
  manifest: Omit<Manifest, "mac">,
): Manifest {
  return { ...manifest, mac: sealed(seal, manifestParts(manifest)) };
}

export const verifyManifest = (seal: Seal, manifest: Manifest) =>
  authentic(seal, manifestParts(manifest), manifest.mac);

export function authenticateManifest(
  seal: Seal,
  manifest: Manifest,
  pin: unknown,
): VerifiedManifest | undefined {
  const text = canonicalJson(manifest);
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (
    digestBytes(text) !== pin ||
    !isObject(snapshot) ||
    !verifyManifest(seal, snapshot as unknown as Manifest)
  )
    return undefined;
  return issueManifest(snapshot);
}

export function issueManifest(
  snapshot: Record<string, unknown>,
  tombstoneDigest?: string,
): VerifiedManifest | undefined {
  if (!Array.isArray(snapshot.pages) || !snapshot.pages.every(isObject))
    return undefined;
  const members = snapshot.pages.map((member) => {
    const { id, bytes, hash } = member as {
      id: string;
      bytes: number;
      hash: string;
    };
    return Object.freeze({ id, bytes, hash });
  });
  const ordinal = (id: string, kind: string) => {
    const prefix = `${kind}:`;
    if (!id.startsWith(prefix)) return undefined;
    const suffix = id.slice(prefix.length);
    if (!/^(0|[1-9][0-9]*)$/.test(suffix)) return undefined;
    const value = Number(suffix);
    return Number.isSafeInteger(value) ? value : undefined;
  };
  const ids = members.map(({ id }) => id);
  const arrange = (kind: string) =>
    ids
      .map((id) => ordinal(id, kind))
      .filter((value): value is number => value !== undefined)
      .sort((a, b) => a - b);
  const directories = arrange("directory");
  const snapshots = arrange("snapshot");
  const streams = arrange("stream");
  const transcriptOrdinals = arrange("transcript");
  const transcripts = members.filter(({ id }) => id.startsWith("transcript:"));
  const contiguous = (ordinals: readonly number[]) =>
    ordinals.length > 0 && ordinals.every((value, index) => value === index);
  const expected = [
    ...directories.map((value) => `directory:${value}`),
    ...snapshots.map((value) => `snapshot:${value}`),
    ...transcriptOrdinals.map((value) => `transcript:${value}`),
    ...streams.map((value) => `stream:${value}`),
  ];
  const rows = members.map(({ id }) => id);
  const buckets =
    contiguous(directories) &&
    directories.length <= DIRECTORY_PAGES &&
    (directories.length & (directories.length - 1)) === 0 &&
    directories.join() === snapshots.join();
  const format =
    snapshot.format === "forge-cloud-portable/4"
      ? rows.join() === "directory:0,snapshot:0,transcript:0"
      : (snapshot.format === "forge-cloud-portable/5" ||
          snapshot.format === "forge-portable/6") &&
        transcripts.length > 0 &&
        contiguous(transcriptOrdinals) &&
        (!streams.length || contiguous(streams)) &&
        buckets;
  if (
    !format ||
    members.length > ROSTER_PAGES ||
    members.length !== expected.length ||
    rows.join() !== expected.join() ||
    members.some(({ bytes, hash }) => !isNat(bytes) || !isDigest(hash))
  )
    return undefined;
  const value = Object.freeze({
    head: snapshot.head,
    eventWatermark: snapshot.eventWatermark,
    recordFloor: snapshot.recordFloor,
    publicDigest: snapshot.publicDigest,
    members: Object.freeze(members),
    transcript: transcripts[0]!,
    transcripts: Object.freeze(transcripts),
    ...(tombstoneDigest === undefined ? {} : { tombstoneDigest }),
    ...(snapshot.format === "forge-portable/6" &&
    typeof snapshot.projectIdentity === "string"
      ? { projectIdentity: snapshot.projectIdentity }
      : {}),
  }) as unknown as VerifiedManifest;
  issued.add(value);
  return value;
}

export const isVerifiedManifest = (value: unknown): value is VerifiedManifest =>
  typeof value === "object" && value !== null && issued.has(value);

export const signRenewal = (seal: Seal, id: string, body: string) =>
  sealed(seal, ["serve/renew/v1", seal.scope, id, body]);
export const verifyRenewal = (
  seal: Seal,
  id: string,
  body: string,
  mac: unknown,
) => authentic(seal, ["serve/renew/v1", seal.scope, id, body], mac);

export interface TokenFields {
  readonly id: string;
  readonly hash: string;
  readonly device: string;
  readonly session: string;
  readonly agent: string | null;
  readonly harness: string | null;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
  readonly approver: string | null;
}

const tokenParts = ({ scope }: Seal, t: TokenFields) => [
  "forge/v3/token/1",
  scope,
  t.id,
  t.hash,
  t.device,
  t.session,
  t.agent,
  t.harness,
  t.expiresAt,
  t.revokedAt,
  ...(t.approver === null ? [] : [t.approver]),
];

export const signToken = (seal: Seal, token: TokenFields) =>
  sealed(seal, tokenParts(seal, token));

export const verifyToken = (seal: Seal, token: TokenFields, mac: unknown) =>
  authentic(seal, tokenParts(seal, token), mac);

export interface ApprovalFields {
  readonly id: string;
  readonly project: string;
  readonly incarnation: string;
  readonly restoreEpoch: string;
  readonly activationDigest: string;
  readonly operation: "restore.promote" | "lane.resume";
  readonly operationDigest: string;
  readonly tokenId: string;
  readonly device: string;
  readonly session: string;
  readonly controlEpoch: number;
  readonly policyIdentity: string;
  readonly status: "pending" | "approved" | "denied" | "spent";
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly decidedAt: number | null;
  readonly deciderIssuer: string | null;
  readonly deciderSubject: string | null;
  readonly spentAt: number | null;
}

const approvalParts = ({ scope }: Seal, approval: ApprovalFields) => [
  "forge/v3/approval/1",
  scope,
  approval.id,
  approval.project,
  approval.incarnation,
  approval.restoreEpoch,
  approval.activationDigest,
  approval.operation,
  approval.operationDigest,
  approval.tokenId,
  approval.device,
  approval.session,
  approval.controlEpoch,
  approval.policyIdentity,
  approval.status,
  approval.requestedAt,
  approval.expiresAt,
  approval.decidedAt,
  approval.deciderIssuer,
  approval.deciderSubject,
  approval.spentAt,
];

export const signApproval = (seal: Seal, approval: ApprovalFields) =>
  sealed(seal, approvalParts(seal, approval));

export const verifyApproval = (
  seal: Seal,
  approval: ApprovalFields,
  mac: unknown,
) => authentic(seal, approvalParts(seal, approval), mac);

export const signRoot = (seal: Seal, body: string) =>
  sealed(seal, rootParts(seal, body));

export const verifyRoot = (seal: Seal, body: string, envelope: unknown) =>
  authentic(seal, rootParts(seal, body), envelope);

const projectIdentityParts = (
  { scope }: Seal,
  project: string,
  identity: string,
) => ["forge/v3/project-identity/1", scope, project, identity];

export const signProjectIdentity = (
  seal: Seal,
  project: string,
  identity: string,
) => sealed(seal, projectIdentityParts(seal, project, identity));

export const verifyProjectIdentity = (
  seal: Seal,
  project: string,
  identity: string,
  mac: unknown,
) => authentic(seal, projectIdentityParts(seal, project, identity), mac);

const holdParts = ({ scope }: Seal, held: boolean) => [
  "forge/v3/hold/1",
  scope,
  held,
];

export const signHold = (seal: Seal, held: boolean) =>
  sealed(seal, holdParts(seal, held));

export const verifyHold = (seal: Seal, held: boolean, mac: unknown) =>
  authentic(seal, holdParts(seal, held), mac);

const holdMoveParts = ({ scope }: Seal, body: string) => [
  "forge/v3/hold-move/1",
  scope,
  body,
];

export const signHoldMove = (seal: Seal, body: string) =>
  sealed(seal, holdMoveParts(seal, body));

export const verifyHoldMove = (seal: Seal, body: string, mac: unknown) =>
  authentic(seal, holdMoveParts(seal, body), mac);

const holdPlacementParts = ({ scope }: Seal, body: string) => [
  "forge/v3/hold-placement/1",
  scope,
  body,
];

export const signHoldPlacement = (seal: Seal, body: string) =>
  sealed(seal, holdPlacementParts(seal, body));

export const verifyHoldPlacement = (seal: Seal, body: string, mac: unknown) =>
  authentic(seal, holdPlacementParts(seal, body), mac);

export interface TicketFields {
  readonly action: "approve" | "deny";
  readonly approvalId: string;
  readonly cookieHash: string;
  readonly expiresAt: number;
  readonly issuedAt: number;
  readonly nonce: string;
  readonly payloadDigest: string;
  readonly project: string;
}

export const approvalIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const browserTokenPattern = /^[A-Za-z0-9_-]{43}$/;
export const approvalHashPattern = /^[0-9a-f]{64}$/;
export const approvalLifetime = 600_000;

const ticketParts = ({ scope }: Seal, t: TicketFields) => [
  "forge/v3/approval-ticket/1",
  scope,
  t.project,
  t.approvalId,
  t.payloadDigest,
  t.action,
  t.cookieHash,
  t.nonce,
  t.issuedAt,
  t.expiresAt,
];

export const signTicket = (seal: Seal, ticket: TicketFields) =>
  `${Buffer.from(canonicalJson(ticket)).toString("base64url")}.${sealed(seal, ticketParts(seal, ticket))}`;

export function readTicket(
  seal: Seal,
  ticket: string,
): TicketFields | undefined {
  if (Buffer.byteLength(ticket) > 1024) return undefined;
  const parts = /^([A-Za-z0-9_-]+)\.([0-9a-f]{16}\.[0-9a-f]{64})$/.exec(ticket);
  if (!parts) return undefined;
  const bytes = Buffer.from(parts[1]!, "base64url");
  if (bytes.toString("base64url") !== parts[1]) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    return undefined;
  }
  if (
    !isObject(payload) ||
    Object.keys(payload).length !== 8 ||
    (payload.action !== "approve" && payload.action !== "deny") ||
    typeof payload.approvalId !== "string" ||
    !approvalIdPattern.test(payload.approvalId) ||
    typeof payload.cookieHash !== "string" ||
    !approvalHashPattern.test(payload.cookieHash) ||
    typeof payload.nonce !== "string" ||
    !browserTokenPattern.test(payload.nonce) ||
    !isDigest(payload.payloadDigest) ||
    typeof payload.project !== "string" ||
    payload.project.length === 0 ||
    typeof payload.issuedAt !== "number" ||
    typeof payload.expiresAt !== "number" ||
    !Number.isSafeInteger(payload.issuedAt) ||
    !Number.isSafeInteger(payload.expiresAt) ||
    payload.expiresAt <= payload.issuedAt ||
    payload.expiresAt - payload.issuedAt > approvalLifetime
  )
    return undefined;
  const fields = payload as unknown as TicketFields;
  return bytes.equals(Buffer.from(canonicalJson(payload))) &&
    authentic(seal, ticketParts(seal, fields), parts[2])
    ? fields
    : undefined;
}

export interface BrowserFields extends Pick<
  TicketFields,
  "project" | "approvalId" | "payloadDigest" | "action" | "nonce" | "expiresAt"
> {
  readonly stateHash: string;
  readonly bindHash: string;
  readonly verifier: string;
  readonly createdAt: number;
  readonly usedAt: number | null;
}

const browserParts = ({ scope }: Seal, b: BrowserFields) => [
  "forge/v3/approval-browser/1",
  scope,
  b.stateHash,
  b.bindHash,
  b.project,
  b.approvalId,
  b.payloadDigest,
  b.action,
  b.nonce,
  b.verifier,
  b.createdAt,
  b.expiresAt,
  b.usedAt,
];

export const signBrowserRow = (seal: Seal, row: BrowserFields) =>
  sealed(seal, browserParts(seal, row));

export const verifyBrowserRow = (
  seal: Seal,
  row: BrowserFields,
  mac: unknown,
) => authentic(seal, browserParts(seal, row), mac);

export const approvalPayloadDigest = (seal: Seal, row: ApprovalFields) =>
  digestValue(approvalParts(seal, row));

const publisherParts = (seal: Seal, body: string) => [
  "forge/v3/publisher/1",
  seal.scope,
  body,
];
export const signPublisher = (seal: Seal, body: string) =>
  sealed(seal, publisherParts(seal, body));
export const verifyPublisher = (seal: Seal, body: string, mac: unknown) =>
  authentic(seal, publisherParts(seal, body), mac);

export const signRestoreGroup = (seal: Seal, body: string) =>
  sealed(seal, ["forge/v3/restore-group/1", seal.scope, body]);
export const verifyRestoreGroup = (seal: Seal, body: string, mac: unknown) =>
  authentic(seal, ["forge/v3/restore-group/1", seal.scope, body], mac);
