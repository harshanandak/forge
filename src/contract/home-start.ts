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
  v.trim() !== "" &&
  v !== "." &&
  v !== ".." &&
  !/[/\\\p{Cc}\p{Cf}]/u.test(v);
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
export async function homeStartHash(
  a: Omit<HomeStart, "argsHash">,
  folder: string,
  salt: Uint8Array = crypto.getRandomValues(new Uint8Array(32)),
): Promise<string> {
  if (!/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(folder) || salt.length !== 32)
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
export type StartExpectation = Pick<
  HomeStart,
  "project" | "nonce" | "deviceKeyId" | "argsHash"
> & { origin: string; ownerPrincipalId: string };
export type StartGrant = StartExpectation & {
  issuedAt: number;
  expiresAt: number;
};
const fields = [
  "origin",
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
  return JSON.stringify([g, btoa(String.fromCharCode(...signature))]);
}
export function decodeStartGrant(
  raw: string,
): { grant: StartGrant; signature: Uint8Array<ArrayBuffer> } | undefined {
  try {
    const [g, s] = JSON.parse(raw) as [StartGrant, string];
    if (
      typeof s !== "string" ||
      typeof g.origin !== "string" ||
      !g.origin.startsWith("https://") ||
      new URL(g.origin).origin !== g.origin ||
      Object.keys(g).length !== 8 ||
      !label(g.project) ||
      typeof g.ownerPrincipalId !== "string" ||
      !g.ownerPrincipalId.trim() ||
      ![g.nonce, g.deviceKeyId, g.argsHash].every(digest) ||
      !Number.isSafeInteger(g.issuedAt) ||
      !Number.isSafeInteger(g.expiresAt) ||
      g.issuedAt < 0 ||
      g.expiresAt <= g.issuedAt ||
      g.expiresAt - g.issuedAt > 60000
    )
      return;
    const signature = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    if (signature.length === 64 && encodeStartGrant(g, signature) === raw)
      return { grant: g, signature };
  } catch {
    return undefined;
  }
}
export async function verifyStartGrant(
  raw: string,
  key: CryptoKey,
  expected: StartExpectation,
  now: number,
): Promise<boolean> {
  const decoded = decodeStartGrant(raw);
  if (!decoded) return false;
  const { grant: g, signature } = decoded;
  return (
    Number.isFinite(now) &&
    now >= g.issuedAt &&
    now < g.expiresAt &&
    fields.every((k) => g[k] === expected[k]) &&
    crypto.subtle
      .verify("Ed25519", key, signature, canonicalStartGrant(g))
      .catch(() => false)
  );
}
