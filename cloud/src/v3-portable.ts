import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import { isDigest, isNat } from "./v3-authority.ts";
import {
  issueManifest,
  type Member,
  type VerifiedManifest,
} from "./v3-seal.ts";
import { COLLECTIONS, PAGE_BYTES, type V3Image } from "./v3-store.ts";

export const PORTABLE_6 = "forge-portable/6";
export const SECURITY_TIERS = ["hosted-mcp", "e2ee"] as const;
export type SecurityTier = (typeof SECURITY_TIERS)[number];

const IDENTITY =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HOST_SEAL = /^[0-9a-f]{16}\.[0-9a-f]{64}$/;
const UNDIGESTED = new Set(["envelopeDigest", "clientAuth", "hostSeal"]);
const FIELDS = [
  "cryptoHeader",
  "eventWatermark",
  "format",
  "head",
  "pages",
  "projectIdentity",
  "publicDigest",
  "recordFloor",
  "securityTier",
  "tombstoneDigest",
];

export interface Portable6 {
  readonly format: typeof PORTABLE_6;
  readonly projectIdentity: string;
  readonly securityTier: SecurityTier;
  readonly cryptoHeader: null;
  readonly head: number;
  readonly eventWatermark: number;
  readonly recordFloor: number;
  readonly tombstoneDigest: string;
  readonly publicDigest: string;
  readonly pages: readonly Member[];
  readonly envelopeDigest: string;
  readonly hostSeal?: string;
}

const refused = (code = "RESTORE_INVALID_ROW") =>
  new ForgeFailure({
    code,
    message:
      code === "PORTABLE_TIER_UNSUPPORTED"
        ? "This Forge build cannot restore an end-to-end encrypted portable archive yet"
        : "Cloud v3 portable restore could not be verified",
    retry: "never",
  });

export const isProjectIdentity = (value: unknown): value is string =>
  typeof value === "string" && IDENTITY.test(value);

export function envelopeDigestOf(manifest: Readonly<Record<string, unknown>>) {
  return digestBytes(
    canonicalJson(
      Object.fromEntries(
        Object.entries(manifest).filter(([key]) => !UNDIGESTED.has(key)),
      ),
    ),
  );
}

export function tombstoneDigestOf(image: Pick<V3Image, "entries">) {
  const tombstones: [string, string, number | null][] = [];
  for (const collection of COLLECTIONS)
    for (const [key, slot] of image.entries[collection])
      if ("deleted" in slot)
        tombstones.push([collection, key, slot.revision ?? null]);
  tombstones.sort((a, b) =>
    a[0] === b[0]
      ? a[1] < b[1]
        ? -1
        : a[1] > b[1]
          ? 1
          : 0
      : a[0] < b[0]
        ? -1
        : 1,
  );
  return digestValue(["forge/portable/6/tombstones", tombstones]);
}

export function buildPortable6(
  fields: Omit<
    Portable6,
    "format" | "envelopeDigest" | "cryptoHeader" | "hostSeal"
  >,
): Portable6 {
  if (!isProjectIdentity(fields.projectIdentity))
    throw refused("INPUT_INVALID");
  if (fields.securityTier !== "hosted-mcp")
    throw refused("PORTABLE_TIER_UNSUPPORTED");
  const unsigned = {
    format: PORTABLE_6,
    projectIdentity: fields.projectIdentity,
    securityTier: fields.securityTier,
    cryptoHeader: null,
    head: fields.head,
    eventWatermark: fields.eventWatermark,
    recordFloor: fields.recordFloor,
    tombstoneDigest: fields.tombstoneDigest,
    publicDigest: fields.publicDigest,
    pages: fields.pages.map(({ id, bytes, hash }) => ({ id, bytes, hash })),
  } as const;
  return { ...unsigned, envelopeDigest: envelopeDigestOf(unsigned) };
}

export function verifyPortable6(
  value: unknown,
  pin: unknown,
): VerifiedManifest & { readonly tombstoneDigest: string } {
  if (!isObject(value) || value.format !== PORTABLE_6) throw refused();
  if (value.securityTier === "e2ee" || "clientAuth" in value)
    throw refused("PORTABLE_TIER_UNSUPPORTED");
  const keys = Object.keys(value).filter(
    (key) => key !== "envelopeDigest" && key !== "hostSeal",
  );
  const manifest = canonicalJson(value);
  let snapshot: Record<string, unknown>;
  try {
    snapshot = JSON.parse(manifest) as Record<string, unknown>;
  } catch {
    throw refused();
  }
  if (
    keys.sort().join() !== FIELDS.join() ||
    !isProjectIdentity(snapshot.projectIdentity) ||
    snapshot.securityTier !== "hosted-mcp" ||
    snapshot.cryptoHeader !== null ||
    ![snapshot.head, snapshot.eventWatermark, snapshot.recordFloor].every(
      isNat,
    ) ||
    !isDigest(snapshot.tombstoneDigest) ||
    !isDigest(snapshot.publicDigest) ||
    !isDigest(snapshot.envelopeDigest) ||
    ("hostSeal" in snapshot &&
      (typeof snapshot.hostSeal !== "string" ||
        !HOST_SEAL.test(snapshot.hostSeal))) ||
    !Array.isArray(snapshot.pages) ||
    !snapshot.pages.every(
      (member) =>
        isObject(member) &&
        Object.keys(member).length === 3 &&
        typeof member.id === "string" &&
        isNat(member.bytes) &&
        member.bytes <= PAGE_BYTES &&
        isDigest(member.hash),
    ) ||
    envelopeDigestOf(snapshot) !== snapshot.envelopeDigest ||
    pin !== snapshot.envelopeDigest
  )
    throw refused();
  const verified = issueManifest(snapshot, snapshot.tombstoneDigest);
  if (verified === undefined) throw refused();
  return verified as VerifiedManifest & { readonly tombstoneDigest: string };
}

export function exportIdentityOf(text: string): string | undefined {
  if (text.trim() === "") return undefined;
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    input = undefined;
  }
  if (
    !isObject(input) ||
    Object.keys(input).length !== 1 ||
    typeof input.projectIdentity !== "string"
  )
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: "Expected an empty body or only a projectIdentity",
      retry: "never",
    });
  return input.projectIdentity;
}
