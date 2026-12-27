import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { SqlDatabase, SqlRow } from "../../../src/ports/store.ts";
import { isProjectName } from "../project-name.ts";
import { TABLE_PROBE } from "../store.ts";
import { approverOf, sha256 } from "../tokens.ts";

export type MemberRole = "owner" | "admin" | "member" | "agent" | "viewer";
export const MEMBER_ROLES = [
  "owner",
  "admin",
  "member",
  "agent",
  "viewer",
] as const;
export const MEMBER_ROLE: MemberRole = "member";
export const isMemberRole = (value: unknown): value is MemberRole =>
  typeof value === "string" &&
  (MEMBER_ROLES as readonly string[]).includes(value);
export type RoleAction =
  "read" | "write" | "device_approve" | "manage_members" | "owner_admin";
export const roleAllows = (role: MemberRole, action: RoleAction): boolean =>
  action === "read"
    ? true
    : action === "write"
      ? role !== "viewer"
      : action === "device_approve"
        ? role !== "agent"
        : action === "manage_members"
          ? role === "owner" || role === "admin"
          : role === "owner";
export const canAssignRole = (actor: MemberRole, target: MemberRole): boolean =>
  actor === "owner" ||
  (actor === "admin" &&
    (target === "member" || target === "agent" || target === "viewer"));
export const canRevokeRole = canAssignRole;
export const DEFAULT_INVITE_TTL_MS = 604_800_000;
export const MAX_INVITE_TTL_MS = 2_592_000_000;
const SECRET_BYTES = 32;
const ORG_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const MEMBERS = "domain_cloud_members";
const LEGACY_ROLE = "tester";
export const INVITES = "domain_cloud_invites";
export const ORGS = "domain_cloud_orgs";
export const ORG_MEMBERS = "domain_cloud_org_members";
export const ORG_PROJECTS = "domain_cloud_org_projects";
const ZONES = "cloud_project_zones";
const COUNT_MOVE = `UPDATE ${ZONES} SET org_id=NEW.org_id, generation=generation+1 WHERE project=NEW.project AND org_id IS NOT NEW.org_id;`;
const START_COUNT = `INSERT INTO ${ZONES} (project, org_id, generation) SELECT NEW.project, NEW.org_id, 1 WHERE NOT EXISTS (SELECT 1 FROM ${ZONES} WHERE project=NEW.project);`;
const REFUSAL =
  "Zone generation is damaged or was written directly, or a project was renamed";
const REFUSE_WRITE = `BEGIN SELECT RAISE(ABORT, '${REFUSAL}'); END`;
const uncounted = (row: "NEW" | "OLD"): string =>
  `NOT EXISTS (SELECT 1 FROM ${ZONES} WHERE project=${row}.project)`;
const FOLLOWS_PROJECT = `EXISTS (SELECT 1 FROM ${ORG_PROJECTS} WHERE project=NEW.project AND org_id=NEW.org_id)`;
const ZONE_SCHEMA = [
  `CREATE TABLE ${ZONES} (project TEXT NOT NULL PRIMARY KEY, org_id TEXT NOT NULL, generation INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE TRIGGER ${ZONES}_count_insert AFTER INSERT ON ${ORG_PROJECTS} BEGIN ${COUNT_MOVE} ${START_COUNT} END`,
  `CREATE TRIGGER ${ZONES}_count_update AFTER UPDATE ON ${ORG_PROJECTS} BEGIN ${COUNT_MOVE} END`,
  `CREATE TRIGGER ${ZONES}_guard_delete BEFORE DELETE ON ${ZONES} ${REFUSE_WRITE}`,
  `CREATE TRIGGER ${ZONES}_guard_insert BEFORE INSERT ON ${ZONES} WHEN (NEW.generation=1 AND NOT EXISTS (SELECT 1 FROM ${ZONES} WHERE project=NEW.project) AND ${FOLLOWS_PROJECT}) IS NOT TRUE ${REFUSE_WRITE}`,
  `CREATE TRIGGER ${ZONES}_guard_project_delete BEFORE DELETE ON ${ORG_PROJECTS} WHEN ${uncounted("OLD")} ${REFUSE_WRITE}`,
  `CREATE TRIGGER ${ZONES}_guard_project_insert BEFORE INSERT ON ${ORG_PROJECTS} WHEN ${uncounted("NEW")} AND EXISTS (SELECT 1 FROM ${ORG_PROJECTS} WHERE project=NEW.project) ${REFUSE_WRITE}`,
  `CREATE TRIGGER ${ZONES}_guard_project_update BEFORE UPDATE ON ${ORG_PROJECTS} WHEN NEW.project IS NOT OLD.project OR ${uncounted("OLD")} ${REFUSE_WRITE}`,
  `CREATE TRIGGER ${ZONES}_guard_update BEFORE UPDATE ON ${ZONES} WHEN (NEW.project=OLD.project AND NEW.org_id<>OLD.org_id AND typeof(OLD.generation)='integer' AND OLD.generation>=1 AND OLD.generation<${Number.MAX_SAFE_INTEGER} AND NEW.generation=OLD.generation+1 AND ${FOLLOWS_PROJECT}) IS NOT TRUE ${REFUSE_WRITE}`,
];
const ZONE_NAMES = ZONE_SCHEMA.map((sql) => `'${sql.split(" ")[2]}'`).join();
export const DIRECTORY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ${MEMBERS} (project TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL, approver TEXT NOT NULL, role TEXT NOT NULL, invite_hash TEXT NOT NULL, added_at INTEGER NOT NULL, revoked_at INTEGER, PRIMARY KEY (project, issuer, subject))`,
  `CREATE TABLE IF NOT EXISTS ${INVITES} (hash TEXT PRIMARY KEY, project TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, used_issuer TEXT, used_subject TEXT, revoked_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS ${ORGS} (org_id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${ORG_MEMBERS} (org_id TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL, approver TEXT NOT NULL, role TEXT NOT NULL, added_at INTEGER NOT NULL, revoked_at INTEGER, PRIMARY KEY (org_id, issuer, subject))`,
  `CREATE TABLE IF NOT EXISTS ${ORG_PROJECTS} (project TEXT PRIMARY KEY, org_id TEXT NOT NULL, added_at INTEGER NOT NULL)`,
  `UPDATE ${MEMBERS} SET role='${MEMBER_ROLE}' WHERE role='${LEGACY_ROLE}'`,
  `UPDATE ${INVITES} SET role='${MEMBER_ROLE}' WHERE role='${LEGACY_ROLE}'`,
];

export interface Org {
  readonly orgId: string;
  readonly slug: string;
  readonly createdAt: number;
}
export interface ProjectZone {
  readonly zoneId: string;
  readonly assignmentGeneration: number;
}
export interface OrgMember extends DirectoryIdentity {
  readonly orgId: string;
  readonly approver: string;
  readonly role: MemberRole;
  readonly addedAt: number;
  readonly revokedAt: number | null;
}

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

const parseRole = (value: unknown): MemberRole | undefined =>
  isMemberRole(value) ? value : undefined;

const orgMemberOf = (row: SqlRow): OrgMember => ({
  orgId: String(row.org_id),
  issuer: String(row.issuer),
  subject: String(row.subject),
  approver: String(row.approver),
  role: String(row.role) as MemberRole,
  addedAt: Number(row.added_at),
  revokedAt: numberOrNull(row.revoked_at),
});

const failure = (code: string, message: string): ForgeFailure =>
  new ForgeFailure({ code, message, retry: "never" });

const requireOrg = (db: SqlDatabase, orgId: string): void => {
  if (
    db.get(`SELECT org_id FROM ${ORGS} WHERE org_id=?`, [orgId]) === undefined
  )
    throw failure("NOT_FOUND", "No such org");
};

const insertOrg = (db: SqlDatabase, slug: string, now: number): Org => {
  if (db.get(`SELECT org_id FROM ${ORGS} WHERE slug=?`, [slug]) !== undefined)
    throw failure("INPUT_CONFLICT", "Org slug already exists");
  const orgId = `org_${base64url(crypto.getRandomValues(new Uint8Array(12)))}`;
  db.run(`INSERT INTO ${ORGS} (org_id, slug, created_at) VALUES (?, ?, ?)`, [
    orgId,
    slug,
    now,
  ]);
  return { orgId, slug, createdAt: now };
};

export function createOrg(db: SqlDatabase, slug: string, now: number): Org {
  if (!ORG_SLUG.test(slug)) throw failure("INPUT_INVALID", "Invalid org slug");
  return db.transaction(() => insertOrg(db, slug, now));
}

const countsMoves = (db: SqlDatabase): boolean => {
  const stored = db.all(
    `SELECT sql FROM sqlite_schema WHERE name IN (${ZONE_NAMES}) ORDER BY name`,
  );
  if (stored.length === 0) return false;
  if (
    stored.length !== ZONE_SCHEMA.length ||
    stored.some(({ sql }, index) => sql !== ZONE_SCHEMA[index])
  )
    throw failure("UNAVAILABLE", "The project move count is damaged");
  return true;
};

const installCount = (db: SqlDatabase): void => {
  if (countsMoves(db)) return;
  for (const statement of ZONE_SCHEMA) db.run(statement);
  db.run(
    `INSERT INTO ${ZONES} (project, org_id, generation) SELECT project, org_id, 1 FROM ${ORG_PROJECTS}`,
  );
};

const countedTransaction = <T>(db: SqlDatabase, body: () => T): T => {
  try {
    return db.transaction(body);
  } catch (error) {
    if (error instanceof Error && error.message.includes(REFUSAL))
      throw failure(
        "UNAVAILABLE",
        "The project move count refused this change",
      );
    throw error;
  }
};

export function upgradeProjectZones(db: SqlDatabase): void {
  countedTransaction(db, () => installCount(db));
}

const countOf = (value: unknown): number | undefined => {
  const count = typeof value === "bigint" ? Number(value) : value;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 1
    ? count
    : undefined;
};

function storedZone(db: SqlDatabase, project: string): ProjectZone | undefined {
  const row = db.get(
    `SELECT p.org_id, z.org_id AS counted_org, z.generation FROM ${ORG_PROJECTS} p LEFT JOIN ${ZONES} z ON z.project=p.project WHERE p.project=?`,
    [project],
  );
  if (row === undefined) return undefined;
  const { org_id: zoneId, counted_org: countedOrg } = row;
  const generation = countOf(row.generation);
  if (
    typeof zoneId !== "string" ||
    zoneId.trim() === "" ||
    countedOrg !== zoneId ||
    generation === undefined
  )
    throw failure("UNAVAILABLE", "The project's organisation row is damaged");
  return { zoneId, assignmentGeneration: generation };
}

export function projectZone(db: SqlDatabase, project: string): ProjectZone {
  if (!countsMoves(db))
    throw failure("UNAVAILABLE", "The member directory is not upgraded");
  const zone = storedZone(db, project);
  if (zone === undefined)
    throw failure("NOT_FOUND", "The project has no organisation");
  return zone;
}

export function bindOrgProject(
  db: SqlDatabase,
  orgId: string,
  project: string,
  now: number,
): void {
  countedTransaction(db, () => {
    requireOrg(db, orgId);
    installCount(db);
    if (storedZone(db, project)?.zoneId === orgId) return;
    db.run(
      `INSERT INTO ${ORG_PROJECTS} (project, org_id, added_at) VALUES (?, ?, ?) ON CONFLICT(project) DO UPDATE SET org_id=excluded.org_id, added_at=excluded.added_at`,
      [project, orgId, now],
    );
  });
}

export interface FirstOrgRequest {
  readonly project: unknown;
  readonly expectedGeneration: unknown;
  readonly createSlug?: unknown;
  readonly orgId?: unknown;
}
export interface ProjectOrg {
  readonly orgId: string;
  readonly slug: string;
  readonly assignmentGeneration: number;
}
export interface FirstOrgAssignment extends ProjectOrg {
  readonly project: string;
  readonly changed: boolean;
}

const storedSlug = (db: SqlDatabase, orgId: string): string | undefined => {
  const row = db.get(`SELECT slug FROM ${ORGS} WHERE org_id=?`, [orgId]);
  if (row === undefined) return undefined;
  if (typeof row.slug !== "string" || !ORG_SLUG.test(row.slug))
    throw failure("UNAVAILABLE", "The organisation row is damaged");
  return row.slug;
};

const boundOrg = (db: SqlDatabase, project: string): ProjectOrg | undefined => {
  const zone = storedZone(db, project);
  if (zone === undefined) return undefined;
  const slug = storedSlug(db, zone.zoneId);
  if (slug === undefined)
    throw failure("UNAVAILABLE", "The project's organisation is missing");
  return {
    orgId: zone.zoneId,
    slug,
    assignmentGeneration: zone.assignmentGeneration,
  };
};

export function projectOrg(
  db: SqlDatabase,
  project: string,
): ProjectOrg | null {
  if (countsMoves(db)) return boundOrg(db, project) ?? null;
  const uncounted = db.get(
    `SELECT project FROM ${ORG_PROJECTS} WHERE project=?`,
    [project],
  );
  if (uncounted === undefined) return null;
  throw failure("UNAVAILABLE", "The member directory is not upgraded");
}

export function assignFirstOrg(
  db: SqlDatabase,
  request: FirstOrgRequest,
  now: number,
): FirstOrgAssignment {
  const { project, createSlug, orgId, expectedGeneration } = request;
  const creates = typeof createSlug === "string" && ORG_SLUG.test(createSlug);
  const joins = typeof orgId === "string" && orgId.trim() !== "";
  if (
    !isProjectName(project) ||
    typeof expectedGeneration !== "number" ||
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 0 ||
    !(creates ? orgId === undefined : joins && createSlug === undefined)
  )
    throw failure("INPUT_INVALID", "Invalid first organisation request");
  if (expectedGeneration !== 0)
    throw failure("INPUT_CONFLICT", "A first assignment expects generation 0");
  return countedTransaction(db, () => {
    installCount(db);
    const current = boundOrg(db, project);
    if (current !== undefined) {
      if (creates ? current.slug !== createSlug : current.orgId !== orgId)
        throw failure(
          "INPUT_CONFLICT",
          "The project already has another organisation",
        );
      return { project, ...current, changed: false };
    }
    const past = db.get(`SELECT generation FROM ${ZONES} WHERE project=?`, [
      project,
    ]);
    if (past !== undefined && countOf(past.generation) === undefined)
      throw failure("UNAVAILABLE", "The project move count is damaged");
    if (past !== undefined)
      throw failure("INPUT_CONFLICT", "The project had an organisation before");
    if (joins && storedSlug(db, orgId) === undefined)
      throw failure("NOT_FOUND", "No such org");
    const target = creates
      ? insertOrg(db, createSlug, now).orgId
      : String(orgId);
    db.run(
      `INSERT INTO ${ORG_PROJECTS} (project, org_id, added_at) VALUES (?, ?, ?)`,
      [project, target, now],
    );
    return { project, ...boundOrg(db, project)!, changed: true };
  });
}

export async function addOrgMember(
  db: SqlDatabase,
  orgId: string,
  identity: DirectoryIdentity,
  role: MemberRole,
  now: number,
): Promise<OrgMember> {
  if (!isMemberRole(role))
    throw failure("INPUT_INVALID", "Invalid member role");
  requireOrg(db, orgId);
  const approver = await approverOf(identity);
  db.run(
    `INSERT INTO ${ORG_MEMBERS} (org_id, issuer, subject, approver, role, added_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(org_id, issuer, subject) DO UPDATE SET approver=excluded.approver, role=excluded.role, revoked_at=NULL`,
    [orgId, identity.issuer, identity.subject, approver, role, now],
  );
  return orgMemberOf(
    db.get(
      `SELECT * FROM ${ORG_MEMBERS} WHERE org_id=? AND issuer=? AND subject=?`,
      [orgId, identity.issuer, identity.subject],
    )!,
  );
}

export const listOrgMembers = (db: SqlDatabase, orgId: string): OrgMember[] =>
  db
    .all(
      `SELECT * FROM ${ORG_MEMBERS} WHERE org_id=? ORDER BY added_at, issuer, subject`,
      [orgId],
    )
    .map(orgMemberOf);

export function revokeOrgMember(
  db: SqlDatabase,
  orgId: string,
  issuer: string,
  subject: string,
  now: number,
): { approver: string } | undefined {
  const row = db.get(
    `SELECT approver FROM ${ORG_MEMBERS} WHERE org_id=? AND issuer=? AND subject=?`,
    [orgId, issuer, subject],
  );
  if (row === undefined) return undefined;
  db.run(
    `UPDATE ${ORG_MEMBERS} SET revoked_at=? WHERE org_id=? AND issuer=? AND subject=? AND revoked_at IS NULL`,
    [now, orgId, issuer, subject],
  );
  return { approver: String(row.approver) };
}

export async function mintInvite(
  db: SqlDatabase,
  project: string,
  role: MemberRole,
  ttlMs: number,
  now: number,
  actorApprover?: string,
): Promise<MintedInvite> {
  if (!isMemberRole(role))
    throw failure("INPUT_INVALID", "Invalid member role");
  const secret = base64url(
    crypto.getRandomValues(new Uint8Array(SECRET_BYTES)),
  );
  const inviteId = await sha256(secret);
  const expiresAt = now + ttlMs;
  db.transaction(() => {
    if (actorApprover !== undefined) {
      const actorRole = requireActorRole(db, project, actorApprover);
      if (!canAssignRole(actorRole, role))
        throw failure("AUTH_FORBIDDEN", "Role cannot mint this invite role");
    }
    db.run(
      `INSERT INTO ${INVITES} (hash, project, role, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`,
      [inviteId, project, role, now, expiresAt],
    );
  });
  return { inviteId, secret, expiresAt };
}

export function listInvites(
  db: SqlDatabase,
  project: string,
  actorApprover?: string,
): Invite[] {
  return db.transaction(() => {
    if (actorApprover !== undefined)
      requireActorRole(db, project, actorApprover);
    return db
      .all(
        `SELECT * FROM ${INVITES} WHERE project=? ORDER BY created_at, hash`,
        [project],
      )
      .map(inviteOf);
  });
}

const requireActorRole = (
  db: SqlDatabase,
  project: string,
  actorApprover: string,
): MemberRole => {
  const role = approverRole(db, project, actorApprover);
  if (role === undefined || !roleAllows(role, "manage_members"))
    throw failure("AUTH_FORBIDDEN", "Owner or admin role is required");
  return role;
};

const assertCanRevoke = (
  actorRole: MemberRole | undefined,
  rawRole: unknown,
  what: string,
): void => {
  if (actorRole === undefined || actorRole === "owner") return;
  const role = parseRole(rawRole);
  if (role === undefined || !canRevokeRole(actorRole, role))
    throw failure("AUTH_FORBIDDEN", `Role cannot revoke this ${what}`);
};

export function revokeInvite(
  db: SqlDatabase,
  project: string,
  inviteId: string,
  now: number,
  actorApprover?: string,
): boolean {
  return db.transaction(() => {
    const actorRole =
      actorApprover === undefined
        ? undefined
        : requireActorRole(db, project, actorApprover);
    const row = db.get(
      `SELECT hash, role FROM ${INVITES} WHERE hash=? AND project=? AND used_at IS NULL AND revoked_at IS NULL`,
      [inviteId, project],
    );
    if (row === undefined) return false;
    assertCanRevoke(actorRole, row.role, "invite");
    db.run(`UPDATE ${INVITES} SET revoked_at=? WHERE hash=?`, [now, inviteId]);
    return true;
  });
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
      !isMemberRole(invite.role) ||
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

const lookupRole = (
  db: SqlDatabase,
  project: string,
  directWhere: string,
  orgWhere: string,
  params: readonly string[],
  present: (table: string) => boolean = () => true,
): MemberRole | undefined => {
  const direct = present(MEMBERS)
    ? db.get(
        `SELECT role, revoked_at FROM ${MEMBERS} WHERE project=? AND ${directWhere}`,
        [project, ...params],
      )
    : undefined;
  if (direct !== undefined)
    return direct.revoked_at === null
      ? parseRole(direct.role === LEGACY_ROLE ? MEMBER_ROLE : direct.role)
      : undefined;
  if (!present(ORG_PROJECTS) || !present(ORG_MEMBERS)) return undefined;
  return parseRole(
    db.get(
      `SELECT m.role FROM ${ORG_PROJECTS} p JOIN ${ORG_MEMBERS} m ON m.org_id=p.org_id WHERE p.project=? AND ${orgWhere} AND m.revoked_at IS NULL`,
      [project, ...params],
    )?.role,
  );
};

export const memberRole = (
  db: SqlDatabase,
  project: string,
  issuer: string,
  subject: string,
): MemberRole | undefined =>
  lookupRole(
    db,
    project,
    "issuer=? AND subject=?",
    "m.issuer=? AND m.subject=?",
    [issuer, subject],
  );

const MAX_ROLE_SQL_PROJECTS = 64;
export const MAX_ROLE_BATCH_PROJECTS = 256;

export function memberRoles(
  db: SqlDatabase,
  projects: readonly string[],
  issuer: string,
  subject: string,
): Map<string, MemberRole> {
  const unique = [...new Set(projects.filter((project) => project !== ""))];
  const resolved = new Map<string, MemberRole>();
  if (unique.length === 0) return resolved;
  const directSeen = new Set<string>();
  for (let i = 0; i < unique.length; i += MAX_ROLE_SQL_PROJECTS) {
    const chunk = unique.slice(i, i + MAX_ROLE_SQL_PROJECTS);
    const placeholders = chunk.map(() => "?").join(",");
    for (const row of db.all(
      `SELECT project, role, revoked_at FROM ${MEMBERS} WHERE issuer=? AND subject=? AND project IN (${placeholders})`,
      [issuer, subject, ...chunk],
    )) {
      const project = String(row.project);
      directSeen.add(project);
      if (row.revoked_at !== null) continue;
      const role = parseRole(row.role);
      if (role !== undefined) resolved.set(project, role);
    }
  }
  const remaining = unique.filter((project) => !directSeen.has(project));
  for (let i = 0; i < remaining.length; i += MAX_ROLE_SQL_PROJECTS) {
    const chunk = remaining.slice(i, i + MAX_ROLE_SQL_PROJECTS);
    const placeholders = chunk.map(() => "?").join(",");
    for (const row of db.all(
      `SELECT p.project, m.role FROM ${ORG_PROJECTS} p JOIN ${ORG_MEMBERS} m ON m.org_id=p.org_id WHERE m.issuer=? AND m.subject=? AND m.revoked_at IS NULL AND p.project IN (${placeholders})`,
      [issuer, subject, ...chunk],
    )) {
      const project = String(row.project);
      if (resolved.has(project)) continue;
      const role = parseRole(row.role);
      if (role !== undefined) resolved.set(project, role);
    }
  }
  return resolved;
}

export const approverRole = (
  db: SqlDatabase,
  project: string,
  approver: string,
): MemberRole | undefined =>
  lookupRole(db, project, "approver=?", "m.approver=?", [approver]);

export const approverRoleReadOnly = (
  db: SqlDatabase,
  project: string,
  approver: string,
): MemberRole | undefined =>
  lookupRole(
    db,
    project,
    "approver=?",
    "m.approver=?",
    [approver],
    (table) => db.get(TABLE_PROBE, [table]) !== undefined,
  );

export const isMember = (
  db: SqlDatabase,
  project: string,
  issuer: string,
  subject: string,
): boolean => memberRole(db, project, issuer, subject) !== undefined;

export const isApproverMember = (
  db: SqlDatabase,
  project: string,
  approver: string,
): boolean => approverRole(db, project, approver) !== undefined;

export function listMembers(
  db: SqlDatabase,
  project: string,
  actorApprover?: string,
): Member[] {
  return db.transaction(() => {
    if (actorApprover !== undefined)
      requireActorRole(db, project, actorApprover);
    return db
      .all(
        `SELECT * FROM ${MEMBERS} WHERE project=? ORDER BY added_at, issuer, subject`,
        [project],
      )
      .map(memberOf);
  });
}

export function revokeMember(
  db: SqlDatabase,
  project: string,
  issuer: string,
  subject: string,
  now: number,
  actorApprover?: string,
): { approver: string } | undefined {
  return db.transaction(() => {
    const actorRole =
      actorApprover === undefined
        ? undefined
        : requireActorRole(db, project, actorApprover);
    const row = db.get(
      `SELECT approver, role FROM ${MEMBERS} WHERE project=? AND issuer=? AND subject=?`,
      [project, issuer, subject],
    );
    if (row !== undefined) {
      assertCanRevoke(actorRole, row.role, "member");
      db.run(
        `UPDATE ${MEMBERS} SET revoked_at=? WHERE project=? AND issuer=? AND subject=? AND revoked_at IS NULL`,
        [now, project, issuer, subject],
      );
      return { approver: String(row.approver) };
    }
    const inherited = db.get(
      `SELECT m.approver, m.role FROM ${ORG_PROJECTS} p JOIN ${ORG_MEMBERS} m ON m.org_id=p.org_id WHERE p.project=? AND m.issuer=? AND m.subject=? AND m.revoked_at IS NULL`,
      [project, issuer, subject],
    );
    if (inherited === undefined) return undefined;
    assertCanRevoke(actorRole, inherited.role, "member");
    const approver = String(inherited.approver);
    db.run(
      `INSERT INTO ${MEMBERS} (project, issuer, subject, approver, role, invite_hash, added_at, revoked_at) VALUES (?, ?, ?, ?, ?, '', ?, ?) ON CONFLICT(project, issuer, subject) DO UPDATE SET revoked_at=COALESCE(revoked_at, excluded.revoked_at)`,
      [project, issuer, subject, approver, String(inherited.role), now, now],
    );
    return { approver };
  });
}

export interface DirectoryNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}
export const DIRECTORY_NAME = "directory";
export const DIRECTORY_BINDING = "DIRECTORY";

export interface DirectoryPort {
  projectZone?(project: string): Promise<ProjectZone>;
  projectOrg?(project: string): Promise<ProjectOrg | null>;
  assignFirstOrg?(request: FirstOrgRequest): Promise<FirstOrgAssignment>;
  mintInvite(
    project: string,
    role: MemberRole,
    ttlMs?: number,
    actorApprover?: string,
  ): Promise<MintedInvite>;
  listInvites(
    project: string,
    actorApprover?: string,
  ): Promise<readonly Invite[]>;
  revokeInvite(
    project: string,
    inviteId: string,
    actorApprover?: string,
  ): Promise<boolean>;
  redeemInvite(
    secret: string,
    identity: DirectoryIdentity,
  ): Promise<Member | undefined>;
  isMember(project: string, issuer: string, subject: string): Promise<boolean>;
  isApproverMember?(project: string, approver: string): Promise<boolean>;
  memberRole?(
    project: string,
    issuer: string,
    subject: string,
  ): Promise<MemberRole | undefined>;
  memberRoles?(
    projects: readonly string[],
    issuer: string,
    subject: string,
  ): Promise<ReadonlyMap<string, MemberRole>>;
  approverRole?(
    project: string,
    approver: string,
  ): Promise<MemberRole | undefined>;
  listMembers(
    project: string,
    actorApprover?: string,
  ): Promise<readonly Member[]>;
  revokeMember(
    project: string,
    issuer: string,
    subject: string,
    actorApprover?: string,
  ): Promise<{ approver: string }>;
}

const PASSED_REFUSALS: readonly unknown[] = ["AUTH_FORBIDDEN", "NOT_FOUND"];
export const ORG_REFUSALS: Readonly<Record<string, number>> = {
  INPUT_INVALID: 400,
  NOT_FOUND: 404,
  INPUT_CONFLICT: 409,
};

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
    passed = PASSED_REFUSALS,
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
      | {
          ok?: boolean;
          value?: unknown;
          error?: { code?: unknown; message?: unknown };
        }
      | undefined;
    if (envelope?.ok !== true) {
      const error = envelope?.error;
      if (typeof error?.code === "string" && passed.includes(error.code))
        throw failure(
          error.code,
          typeof error.message === "string"
            ? error.message
            : error.code === "NOT_FOUND"
              ? "Not found"
              : "Forbidden",
        );
      throw unavailable();
    }
    return envelope.value;
  }
  const withQuery = (path: string, values: Record<string, string>) =>
    `${path}?${new URLSearchParams(values)}`;
  const lookup = (path: string, values: Record<string, string>) =>
    call(withQuery(path, values), "GET") as Promise<{
      active: boolean;
      role?: unknown;
    }>;
  const roleOf = ({ active, role }: { active: boolean; role?: unknown }) =>
    active !== true
      ? undefined
      : role === undefined
        ? MEMBER_ROLE
        : parseRole(role);
  const memberRoleSingle = async (
    project: string,
    issuer: string,
    subject: string,
  ) => roleOf(await lookup("/member", { project, issuer, subject }));
  const memberRolesBatched = async (
    projects: readonly string[],
    issuer: string,
    subject: string,
  ): Promise<ReadonlyMap<string, MemberRole>> => {
    const unique = [...new Set(projects.filter((project) => project !== ""))];
    const resolved = new Map<string, MemberRole>();
    if (unique.length === 0) return resolved;
    const stub = namespace.get(namespace.idFromName(DIRECTORY_NAME));
    for (let i = 0; i < unique.length; i += MAX_ROLE_BATCH_PROJECTS) {
      const chunk = unique.slice(i, i + MAX_ROLE_BATCH_PROJECTS);
      const response = await stub.fetch(
        new Request("https://directory.internal/member-roles", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projects: chunk, issuer, subject }),
        }),
      );
      const envelope = (await response.json().catch(() => undefined)) as
        | {
            ok?: boolean;
            value?: unknown;
            error?: { code?: unknown };
          }
        | undefined;
      const rawRoles =
        envelope?.ok === true &&
        typeof envelope.value === "object" &&
        envelope.value !== null &&
        !Array.isArray(envelope.value)
          ? (envelope.value as { roles?: unknown }).roles
          : undefined;
      if (
        rawRoles !== undefined &&
        typeof rawRoles === "object" &&
        rawRoles !== null &&
        !Array.isArray(rawRoles)
      ) {
        const record = rawRoles as Record<string, unknown>;
        for (const project of chunk) {
          if (!Object.hasOwn(record, project)) continue;
          const role = parseRole(record[project]);
          if (role !== undefined) resolved.set(project, role);
        }
        continue;
      }
      const unsupported =
        response.status === 404 ||
        envelope?.error?.code === "UNKNOWN_COMMAND" ||
        envelope?.ok === true;
      if (!unsupported) throw unavailable();
      const rest = unique.slice(i);
      const entries = await Promise.all(
        rest.map(
          async (project) =>
            [
              project,
              await memberRoleSingle(project, issuer, subject),
            ] as const,
        ),
      );
      for (const [project, role] of entries)
        if (role !== undefined) resolved.set(project, role);
      return resolved;
    }
    return resolved;
  };
  return {
    projectZone: (project) =>
      call(
        withQuery("/project-zone", { project }),
        "GET",
      ) as Promise<ProjectZone>,
    projectOrg: (project) =>
      call(
        withQuery("/project-org", { project }),
        "GET",
      ) as Promise<ProjectOrg | null>,
    assignFirstOrg: (request) =>
      call(
        "/project-org",
        "POST",
        request,
        Object.keys(ORG_REFUSALS),
      ) as Promise<FirstOrgAssignment>,
    mintInvite: async (project, role, ttlMs, actorApprover) =>
      (await call("/invites", "POST", {
        project,
        role,
        ...(ttlMs === undefined ? {} : { ttlMs }),
        ...(actorApprover === undefined ? {} : { actorApprover }),
      })) as MintedInvite,
    listInvites: async (project, actorApprover) =>
      (await call(
        withQuery("/invites", {
          project,
          ...(actorApprover === undefined ? {} : { actorApprover }),
        }),
        "GET",
      )) as Invite[],
    revokeInvite: async (project, inviteId, actorApprover) =>
      (
        (await call("/invites/revoke", "POST", {
          project,
          inviteId,
          ...(actorApprover === undefined ? {} : { actorApprover }),
        })) as {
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
      (await lookup("/member", { project, issuer, subject })).active === true,
    memberRole: memberRoleSingle,
    memberRoles: memberRolesBatched,
    isApproverMember: async (project, approver) =>
      (await lookup("/approver-member", { project, approver })).active === true,
    approverRole: async (project, approver) =>
      roleOf(await lookup("/approver-member", { project, approver })),
    listMembers: async (project, actorApprover) =>
      (await call(
        withQuery("/members", {
          project,
          ...(actorApprover === undefined ? {} : { actorApprover }),
        }),
        "GET",
      )) as Member[],
    revokeMember: async (project, issuer, subject, actorApprover) =>
      (await call("/members/revoke", "POST", {
        project,
        issuer,
        subject,
        ...(actorApprover === undefined ? {} : { actorApprover }),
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

const resolveMemberRole = async (
  directory: DirectoryPort,
  project: string,
  identity: DirectoryIdentity,
): Promise<MemberRole | undefined> =>
  directory.memberRole !== undefined
    ? await directory.memberRole(project, identity.issuer, identity.subject)
    : (await directory.isMember(project, identity.issuer, identity.subject))
      ? MEMBER_ROLE
      : undefined;

export const memberRoleOf = async (
  directory: DirectoryPort | undefined,
  project: string,
  identity: DirectoryIdentity,
): Promise<MemberRole | undefined> =>
  directory === undefined
    ? undefined
    : resolveMemberRole(directory, project, identity).catch(() => undefined);

export const checkDeviceApproval = async (
  directory: DirectoryPort,
  project: string,
  identity: DirectoryIdentity,
): Promise<boolean> => {
  const role = await resolveMemberRole(directory, project, identity);
  return role !== undefined && roleAllows(role, "device_approve");
};

export const canApproveDevice = async (
  directory: DirectoryPort | undefined,
  project: string,
  identity: DirectoryIdentity,
): Promise<boolean> =>
  directory === undefined
    ? false
    : checkDeviceApproval(directory, project, identity).catch(() => false);

export function admitInviteInput(
  actorRole: MemberRole,
  input: Record<string, unknown>,
): { readonly role: MemberRole; readonly ttlMs: number | undefined } {
  const role = input.role === undefined ? MEMBER_ROLE : input.role;
  if (!isMemberRole(role))
    throw failure(
      "INPUT_INVALID",
      "role must be owner, admin, member, agent or viewer",
    );
  if (!canAssignRole(actorRole, role))
    throw failure("AUTH_FORBIDDEN", "Role cannot mint this invite role");
  if (input.ttlDays === undefined) return { role, ttlMs: undefined };
  if (
    typeof input.ttlDays !== "number" ||
    !Number.isSafeInteger(input.ttlDays) ||
    input.ttlDays <= 0
  )
    throw failure("INPUT_INVALID", "ttlDays must be a positive safe integer");
  const ttlMs = input.ttlDays * 86_400_000;
  if (ttlMs > MAX_INVITE_TTL_MS)
    throw failure("INPUT_INVALID", "ttlDays is over 30 days");
  return { role, ttlMs };
}

export const memberAllowed = async (
  directory: DirectoryPort | undefined,
  project: string,
  identity: DirectoryIdentity,
): Promise<boolean> =>
  (await memberRoleOf(directory, project, identity)) !== undefined;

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
