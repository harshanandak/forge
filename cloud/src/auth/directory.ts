import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { SqlDatabase, SqlRow } from "../../../src/ports/store.ts";
import { approverOf, sha256 } from "../tokens.ts";

export type MemberRole = "tester";
export const MEMBER_ROLE: MemberRole = "tester";
export const DEFAULT_INVITE_TTL_MS = 604_800_000;
export const MAX_INVITE_TTL_MS = 2_592_000_000;
const SECRET_BYTES = 32;

export const MEMBERS = "domain_cloud_members";
export const INVITES = "domain_cloud_invites";
export const DIRECTORY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ${MEMBERS} (project TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL, approver TEXT NOT NULL, role TEXT NOT NULL, invite_hash TEXT NOT NULL, added_at INTEGER NOT NULL, revoked_at INTEGER, PRIMARY KEY (project, issuer, subject))`,
  `CREATE TABLE IF NOT EXISTS ${INVITES} (hash TEXT PRIMARY KEY, project TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, used_issuer TEXT, used_subject TEXT, revoked_at INTEGER)`,
];

export interface Member {
  readonly project: string;
  readonly issuer: string;
  readonly subject: string;
  readonly approver: string;
  readonly role: MemberRole;
  readonly addedAt: number;
  readonly revokedAt: number | null;
}
export interface Invite {
  readonly inviteId: string;
  readonly project: string;
  readonly role: MemberRole;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly usedAt: number | null;
  readonly usedIssuer: string | null;
  readonly usedSubject: string | null;
  readonly revokedAt: number | null;
}
export interface MintedInvite {
  readonly inviteId: string;
  readonly secret: string;
  readonly expiresAt: number;
}
export interface DirectoryIdentity {
  readonly issuer: string;
  readonly subject: string;
}

const numberOrNull = (value: unknown): number | null =>
  value === null ? null : Number(value);
const textOrNull = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const memberOf = (row: SqlRow): Member => ({
  project: String(row.project),
  issuer: String(row.issuer),
  subject: String(row.subject),
  approver: String(row.approver),
  role: String(row.role) as MemberRole,
  addedAt: Number(row.added_at),
  revokedAt: numberOrNull(row.revoked_at),
});

const inviteOf = (row: SqlRow): Invite => ({
  inviteId: String(row.hash),
  project: String(row.project),
  role: String(row.role) as MemberRole,
  createdAt: Number(row.created_at),
  expiresAt: Number(row.expires_at),
  usedAt: numberOrNull(row.used_at),
  usedIssuer: textOrNull(row.used_issuer),
  usedSubject: textOrNull(row.used_subject),
  revokedAt: numberOrNull(row.revoked_at),
});

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

export async function mintInvite(
  db: SqlDatabase,
  project: string,
  role: MemberRole,
  ttlMs: number,
  now: number,
): Promise<MintedInvite> {
  const secret = base64url(
    crypto.getRandomValues(new Uint8Array(SECRET_BYTES)),
  );
  const inviteId = await sha256(secret);
  const expiresAt = now + ttlMs;
  db.run(
    `INSERT INTO ${INVITES} (hash, project, role, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`,
    [inviteId, project, role, now, expiresAt],
  );
  return { inviteId, secret, expiresAt };
}

export function listInvites(db: SqlDatabase, project: string): Invite[] {
  return db
    .all(`SELECT * FROM ${INVITES} WHERE project=? ORDER BY created_at, hash`, [
      project,
    ])
    .map(inviteOf);
}

export function revokeInvite(
  db: SqlDatabase,
  project: string,
  inviteId: string,
  now: number,
): boolean {
  const row = db.get(
    `SELECT hash FROM ${INVITES} WHERE hash=? AND project=? AND used_at IS NULL AND revoked_at IS NULL`,
    [inviteId, project],
  );
  if (row === undefined) return false;
  db.run(`UPDATE ${INVITES} SET revoked_at=? WHERE hash=?`, [now, inviteId]);
  return true;
}

export async function redeemInvite(
  db: SqlDatabase,
  secret: string,
  identity: DirectoryIdentity,
  now: number,
): Promise<Member | undefined> {
  const hash = await sha256(secret);
  const approver = await approverOf(identity);
  return db.transaction(() => {
    const invite = db.get(`SELECT * FROM ${INVITES} WHERE hash=?`, [hash]);
    const project = invite === undefined ? "" : String(invite.project);
    const mine = `SELECT * FROM ${MEMBERS} WHERE project=? AND issuer=? AND subject=?`;
    const existing = db.get(mine, [project, identity.issuer, identity.subject]);
    if (existing !== undefined && existing.revoked_at === null)
      return memberOf(existing);
    if (
      invite === undefined ||
      invite.used_at !== null ||
      invite.revoked_at !== null ||
      Number(invite.expires_at) <= now
    )
      return undefined;
    if (
      existing !== undefined &&
      existing.revoked_at !== null &&
      Number(invite.created_at) <= Number(existing.revoked_at)
    )
      return undefined;
    db.run(
      `UPDATE ${INVITES} SET used_at=?, used_issuer=?, used_subject=? WHERE hash=?`,
      [now, identity.issuer, identity.subject, hash],
    );
    db.run(
      `INSERT INTO ${MEMBERS} (project, issuer, subject, approver, role, invite_hash, added_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(project, issuer, subject) DO UPDATE SET approver=excluded.approver, role=excluded.role, invite_hash=excluded.invite_hash, revoked_at=NULL`,
      [
        project,
        identity.issuer,
        identity.subject,
        approver,
        String(invite.role),
        hash,
        now,
      ],
    );
    const admitted = db.get(mine, [project, identity.issuer, identity.subject]);
    return admitted === undefined ? undefined : memberOf(admitted);
  });
}

export function isMember(
  db: SqlDatabase,
  project: string,
  issuer: string,
  subject: string,
): boolean {
  return (
    db.get(
      `SELECT subject FROM ${MEMBERS} WHERE project=? AND issuer=? AND subject=? AND revoked_at IS NULL`,
      [project, issuer, subject],
    ) !== undefined
  );
}

export function isApproverMember(
  db: SqlDatabase,
  project: string,
  approver: string,
): boolean {
  return (
    db.get(
      `SELECT subject FROM ${MEMBERS} WHERE project=? AND approver=? AND revoked_at IS NULL`,
      [project, approver],
    ) !== undefined
  );
}

export function listMembers(db: SqlDatabase, project: string): Member[] {
  return db
    .all(
      `SELECT * FROM ${MEMBERS} WHERE project=? ORDER BY added_at, issuer, subject`,
      [project],
    )
    .map(memberOf);
}

export function revokeMember(
  db: SqlDatabase,
  project: string,
  issuer: string,
  subject: string,
  now: number,
): { approver: string } | undefined {
  const row = db.get(
    `SELECT approver FROM ${MEMBERS} WHERE project=? AND issuer=? AND subject=?`,
    [project, issuer, subject],
  );
  if (row === undefined) return undefined;
  db.run(
    `UPDATE ${MEMBERS} SET revoked_at=? WHERE project=? AND issuer=? AND subject=? AND revoked_at IS NULL`,
    [now, project, issuer, subject],
  );
  return { approver: String(row.approver) };
}

export interface DirectoryNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}
export const DIRECTORY_NAME = "directory";
export const DIRECTORY_BINDING = "DIRECTORY";

export interface DirectoryPort {
  mintInvite(
    project: string,
    role: MemberRole,
    ttlMs?: number,
  ): Promise<MintedInvite>;
  listInvites(project: string): Promise<readonly Invite[]>;
  revokeInvite(project: string, inviteId: string): Promise<boolean>;
  redeemInvite(
    secret: string,
    identity: DirectoryIdentity,
  ): Promise<Member | undefined>;
  isMember(project: string, issuer: string, subject: string): Promise<boolean>;
  isApproverMember?(project: string, approver: string): Promise<boolean>;
  listMembers(project: string): Promise<readonly Member[]>;
  revokeMember(
    project: string,
    issuer: string,
    subject: string,
  ): Promise<{ approver: string }>;
}

const unavailable = (): ForgeFailure =>
  new ForgeFailure({
    code: "UNAVAILABLE",
    message: "The member directory is unavailable",
    retry: "safe",
  });

export function durableDirectory(namespace: DirectoryNamespace): DirectoryPort {
  async function call(
    path: string,
    method: "GET" | "POST",
    body?: unknown,
  ): Promise<unknown> {
    const stub = namespace.get(namespace.idFromName(DIRECTORY_NAME));
    const response = await stub.fetch(
      new Request(`https://directory.internal${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            }),
      }),
    );
    const envelope = (await response.json().catch(() => undefined)) as
      { ok?: boolean; value?: unknown } | undefined;
    if (envelope?.ok !== true) throw unavailable();
    return envelope.value;
  }
  const withQuery = (path: string, values: Record<string, string>) =>
    `${path}?${new URLSearchParams(values)}`;
  return {
    mintInvite: async (project, role, ttlMs) =>
      (await call("/invites", "POST", {
        project,
        role,
        ...(ttlMs === undefined ? {} : { ttlMs }),
      })) as MintedInvite,
    listInvites: async (project) =>
      (await call(withQuery("/invites", { project }), "GET")) as Invite[],
    revokeInvite: async (project, inviteId) =>
      (
        (await call("/invites/revoke", "POST", { project, inviteId })) as {
          revoked: boolean;
        }
      ).revoked,
    redeemInvite: async (secret, identity) => {
      try {
        return (await call("/redeem", "POST", {
          secret,
          issuer: identity.issuer,
          subject: identity.subject,
        })) as Member;
      } catch {
        return undefined;
      }
    },
    isMember: async (project, issuer, subject) =>
      (
        (await call(
          withQuery("/member", { project, issuer, subject }),
          "GET",
        )) as {
          active: boolean;
        }
      ).active === true,
    isApproverMember: async (project, approver) =>
      (
        (await call(
          withQuery("/approver-member", { project, approver }),
          "GET",
        )) as {
          active: boolean;
        }
      ).active === true,
    listMembers: async (project) =>
      (await call(withQuery("/members", { project }), "GET")) as Member[],
    revokeMember: async (project, issuer, subject) =>
      (await call("/members/revoke", "POST", {
        project,
        issuer,
        subject,
      })) as { approver: string },
  };
}

export function directoryClient(env: unknown): DirectoryPort | undefined {
  const namespace = (env as Record<string, unknown> | undefined)?.[
    DIRECTORY_BINDING
  ] as DirectoryNamespace | null | undefined;
  return namespace !== null &&
    namespace !== undefined &&
    typeof namespace === "object" &&
    typeof namespace.idFromName === "function" &&
    typeof namespace.get === "function"
    ? durableDirectory(namespace)
    : undefined;
}

export async function memberAllowed(
  directory: DirectoryPort | undefined,
  project: string,
  identity: DirectoryIdentity,
): Promise<boolean> {
  if (directory === undefined) return false;
  try {
    return await directory.isMember(project, identity.issuer, identity.subject);
  } catch {
    return false;
  }
}

export interface MemberRevocation {
  readonly member: { readonly approver: string };
  readonly devices:
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: unknown };
}

export async function revokeMemberEverywhere(
  env: unknown,
  project: string,
  issuer: string,
  subject: string,
): Promise<MemberRevocation> {
  const directory = directoryClient(env);
  if (directory === undefined)
    throw new ForgeFailure({
      code: "AUTH_CONFIG_UNAVAILABLE",
      message: "The member directory is not configured",
      retry: "never",
    });
  const member = await directory.revokeMember(project, issuer, subject);
  const projects = (env as { PROJECTS?: DirectoryNamespace | null } | undefined)
    ?.PROJECTS;
  if (
    projects === undefined ||
    projects === null ||
    typeof projects.idFromName !== "function" ||
    typeof projects.get !== "function"
  )
    throw new ForgeFailure({
      code: "AUTH_CONFIG_UNAVAILABLE",
      message: "The project binding is not configured",
      retry: "never",
    });
  const response = await projects.get(projects.idFromName(project)).fetch(
    new Request(
      `https://project.internal/p/${encodeURIComponent(project)}/revoke`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approver: member.approver }),
      },
    ),
  );
  const envelope = (await response.json().catch(() => undefined)) as
    { ok?: boolean; value?: unknown; error?: unknown } | undefined;
  return response.ok && envelope?.ok === true
    ? { member, devices: { ok: true, value: envelope.value } }
    : {
        member,
        devices: {
          ok: false,
          error: envelope?.error ?? { code: "UNAVAILABLE" },
        },
      };
}
