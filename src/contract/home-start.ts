export interface HomeStart {
  kind: "serve.up";
  project: string;
  address: string;
  port: number;
  background: boolean;
  folderLabel: string;
  argsHash: string;
  nonce: string;
  deviceKeyId: string;
}
const digest = (v: unknown) =>
  typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const label = (v: unknown) =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 128 &&
  v.trim() === v &&
  !v.includes("  ") &&
  v !== "." &&
  v !== ".." &&
  !/[/\\\p{Cs}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Z}\u2800]/u.test(
    v.replaceAll(" ", ""),
  );
function literal(ip: string) {
  try {
    if (ip.includes(":"))
      return (
        /^[a-fA-F0-9:.]+$/.test(ip) &&
        !["[::]", "[::ffff:0:0]"].includes(
          new URL("https://[" + ip + "]").hostname,
        )
      );
    return (
      /^\d+(?:\.\d+){3}$/.test(ip) &&
      ip !== "0.0.0.0" &&
      new URL("https://" + ip).hostname === ip
    );
  } catch {
    return false;
  }
}
export function parseHomeStart(input: unknown): HomeStart | undefined {
  if (
    !input ||
    typeof input !== "object" ||
    Reflect.ownKeys(input).length !== 9
  )
    return;
  const a = { ...input } as HomeStart;
  if (
    Object.keys(a).length === 9 &&
    a.kind === "serve.up" &&
    label(a.project) &&
    label(a.folderLabel) &&
    typeof a.address === "string" &&
    literal(a.address) &&
    Number.isInteger(a.port) &&
    a.port > 0 &&
    a.port <= 65535 &&
    typeof a.background === "boolean" &&
    digest(a.argsHash) &&
    digest(a.nonce) &&
    digest(a.deviceKeyId)
  )
    return a;
}
const bytes = (fields: unknown[]) =>
  new TextEncoder().encode(JSON.stringify(fields));
export const absoluteHomeFolder = (folder: string): boolean =>
  /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(folder);
export async function homeStartHash(
  a: Omit<HomeStart, "argsHash">,
  folder: string,
  salt: Uint8Array = crypto.getRandomValues(new Uint8Array(32)),
): Promise<string> {
  if (!absoluteHomeFolder(folder) || salt.length !== 32)
    throw new Error("Invalid start arguments");
  const target = [a.kind, a.project, a.address, a.port, a.background];
  const path = [a.folderLabel, folder, Array.from(salt)];
  const data = bytes([
    "forge/home-start/args/1",
    ...target,
    ...path,
    a.nonce,
    a.deviceKeyId,
  ]);
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
export type StartExpectation = HomeStart & {
  serviceProject: string;
  origin: string;
  ownerPrincipalId: string;
};
export type StartGrant = StartExpectation & {
  issuedAt: number;
  expiresAt: number;
};
const fields = [
  "origin",
  "serviceProject",
  "kind",
  "address",
  "port",
  "background",
  "folderLabel",
  "project",
  "ownerPrincipalId",
  "nonce",
  "deviceKeyId",
  "argsHash",
] as const;
export function canonicalStartGrant(g: StartGrant): Uint8Array<ArrayBuffer> {
  return bytes([
    "forge/home-start/1",
    ...fields.map((k) => g[k]),
    g.issuedAt,
    g.expiresAt,
  ]);
}
export function encodeStartGrant(g: StartGrant, signature: Uint8Array): string {
  const keys = [...fields, "issuedAt", "expiresAt"] as const;
  const ordered = Object.fromEntries(keys.map((k) => [k, g[k]]));
  return JSON.stringify([
    { ...ordered, ...g },
    btoa(String.fromCharCode(...signature)),
  ]);
}
export function decodeStartGrant(
  raw: string,
): { grant: StartGrant; signature: Uint8Array<ArrayBuffer> } | undefined {
  try {
    const [g, s] = JSON.parse(raw) as [StartGrant, string];
    const {
      origin,
      serviceProject,
      ownerPrincipalId,
      issuedAt,
      expiresAt,
      ...action
    } = g;
    if (
      typeof s !== "string" ||
      typeof origin !== "string" ||
      !origin.startsWith("https://") ||
      new URL(origin).origin !== origin ||
      !label(serviceProject) ||
      !parseHomeStart(action) ||
      typeof ownerPrincipalId !== "string" ||
      !ownerPrincipalId.trim() ||
      !Number.isSafeInteger(issuedAt) ||
      !Number.isSafeInteger(expiresAt) ||
      issuedAt < 0 ||
      expiresAt <= issuedAt ||
      expiresAt - issuedAt > 60000
    )
      return;
    const signature = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    if (signature.length === 64 && encodeStartGrant(g, signature) === raw)
      return { grant: g, signature };
  } catch {
    return undefined;
  }
}
export const clockSkewMs = 60000;
export async function verifyStartGrant(
  raw: string,
  key: CryptoKey,
  expected: StartExpectation,
  now: number,
  onClockDifference?: (seconds: number) => void,
  onExpired?: () => void,
): Promise<boolean> {
  const decoded = decodeStartGrant(raw);
  if (!decoded) return false;
  const { grant: g, signature } = decoded;
  if (!(
    Number.isFinite(now) &&
    fields.every((k) => g[k] === expected[k]) &&
    (await crypto.subtle
      .verify("Ed25519", key, signature, canonicalStartGrant(g))
      .catch(() => false))
  ))
    return false;
  if (now >= g.expiresAt + clockSkewMs) {
    onExpired?.();
    return false;
  }
  if (now < g.issuedAt - clockSkewMs) {
    onClockDifference?.(Math.round(Math.abs(now - g.issuedAt) / 1000));
    return false;
  }
  return true;
}
