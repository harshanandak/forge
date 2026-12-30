import {
  parseHomeStart,
  canonicalStartGrant,
  encodeStartGrant,
  type HomeStart,
} from "../../../src/contract/home-start.ts";
import type { IdentityClaims } from "../../../src/ports/identity.ts";
// Device login through the project Durable Object. The engine (device-login.ts) keeps its state in
// one private row, updated inside the object's synchronous transaction; the token it mints lives in
// the same project database. This slice has no approve route: nothing here can approve a login.
import { issueBinding } from "../v3-binding.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { MAX_FANOUT_PROJECTS } from "../../../src/contract/fanout.ts";
import { isLoginSession } from "../../../src/contract/login-session.ts";
import { storageFailure } from "../storage-failure.ts";
import { TABLE_PROBE } from "../store.ts";
import type { SqlDatabase } from "../../../src/ports/store.ts";
import {
  approverOf,
  issueToken,
  revokeToken,
  same,
  sha256,
} from "../tokens.ts";
import { admittedProjects, isAdmitted } from "../v3-selector.ts";
import {
  canApproveDevice,
  checkDeviceApproval,
  directoryClient,
  type DirectoryNamespace,
  type DirectoryPort,
} from "./directory.ts";
import {
  createDeviceLogin,
  DeviceLoginFailure,
  type ChallengeState,
  type ChallengeStore,
  type LoginError,
} from "./device-login.ts";

/** Fixed lifetime of a device token minted by login: 30 days (owner decision A). */
export const LOGIN_TTL_MS = 2_592_000_000;
export const LOGIN = "domain_cloud_login";
export const LOGIN_MIGRATION = {
  id: "003_cloud_login",
  statements: [
    `CREATE TABLE IF NOT EXISTS ${LOGIN} (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL)`,
  ],
};

/** Counters for the browser's approval attempts. They live outside the login row, so a refusal never writes it. */
export const LIMITS = "domain_cloud_browser_attempts";
export const LIMITS_MIGRATION = {
  id: "004_cloud_browser_attempts",
  statements: [
    `CREATE TABLE IF NOT EXISTS ${LIMITS} (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL)`,
  ],
};

export interface LoginMint {
  id: string;
  token: string;
  device: string;
  expiresAt: string;
  revoke: () => void;
}
export type LoginMinter = (input: {
  device: string;
  session: string | null;
  approver: string;
}) => Promise<LoginMint>;

export function initializeLoginTables(db: SqlDatabase): void {
  const found = new Set(
    db
      .all(
        `SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('${LOGIN}', '${LIMITS}')`,
      )
      .map((row) => String(row.name)),
  );
  const missing: (typeof LOGIN_MIGRATION)[] = [];
  if (!found.has(LOGIN)) missing.push(LOGIN_MIGRATION);
  if (!found.has(LIMITS)) missing.push(LIMITS_MIGRATION);
  if (missing.length === 0) return;
  db.transaction(() => {
    for (const migration of missing)
      for (const statement of migration.statements) db.exec(statement);
  });
}

// Public start budget: a fixed window, shared by the project and by each address.
const WINDOW_MS = 60_000;
const PROJECT_STARTS = 30;
const ADDRESS_STARTS = 5;
const DEVICE = /^[A-Za-z0-9][\w.:-]{0,127}$/;
const DEVICE_CODE = /^[A-Za-z0-9_-]{43}$/;
const SECRET = /^[A-Za-z0-9_-]{43,512}$/;
const NO_STORE = { "Cache-Control": "no-store" };

/** The Worker and object settings; read by name, so any shape of environment is accepted. */
export type LoginEnv = Readonly<Record<string, unknown>>;

export const isLoginRoute = (request: Request): boolean =>
  request.method === "POST" &&
  /^\/p\/[^/]+\/login(start|poll|mint)$/.test(new URL(request.url).pathname);

export const MINT_HEADER = "X-Forge-Mint";
export const PORTAL_HEADER = "X-Forge-Portal";
const MINT_TTL_MS = 30_000;
export const PORTAL_ASSERTION_MS = MINT_TTL_MS;
const MINT_SKEW_MS = 5_000;
const SIBLING_CALL_MS = 5_000;
const MINT_LEDGER_MS = 600_000;
const MINT_DOMAIN = "forge/login-mint/v1\0";

export interface FanoutStatus {
  readonly project: string;
  readonly status:
    "minted" | "failed" | "skipped" | "revoked" | "revoke_failed";
}
interface SiblingMint {
  readonly project: string;
  readonly id: string;
  readonly token: string;
  readonly expiresAt: string;
}
type Who = { readonly issuer: string; readonly subject: string };
type Label = { readonly label: string; readonly session?: string };

export async function mintAssertion(
  key: CryptoKey,
  parts: readonly unknown[],
  expiresAt: number,
): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(
      MINT_DOMAIN + JSON.stringify([...parts, expiresAt]),
    ),
  );
  const tag = Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${expiresAt}.${tag}`;
}

export async function assertionHolds(
  key: CryptoKey,
  header: string,
  parts: readonly unknown[],
  now: number,
): Promise<boolean> {
  const expiresAt = Number(header.slice(0, Math.max(header.indexOf("."), 0)));
  return (
    Number.isSafeInteger(expiresAt) &&
    expiresAt > now &&
    expiresAt <= now + MINT_TTL_MS + MINT_SKEW_MS &&
    same(header, await mintAssertion(key, parts, expiresAt))
  );
}

export function claimSingleUse(db: SqlDatabase, nonce: string): boolean {
  const now = Date.now();
  return loginStore(db).conditionalUpdate((state) => {
    const held = state as LoginState;
    const kept = Object.entries(held.mints ?? {}).filter(
      ([, row]) => now - row.at < MINT_LEDGER_MS,
    );
    if (kept.some(([name]) => name === nonce)) return false;
    held.mints = {
      ...Object.fromEntries(kept),
      [nonce]: { id: null, at: now },
    };
    return true;
  });
}

export async function verifyPortalAssertion(
  db: SqlDatabase,
  env: LoginEnv,
  parts: readonly unknown[],
  header: string | null,
): Promise<boolean> {
  if (header === null) return false;
  const key = await importLoginKey(String(env.DEVICE_LOGIN_HMAC_KEY)).catch(
    () => undefined,
  );
  if (key === undefined) return false;
  if (!(await assertionHolds(key, header, parts, Date.now()))) return false;
  return claimSingleUse(db, header.slice(header.indexOf(".") + 1));
}

export async function portalCall(
  env: LoginEnv,
  project: string,
  route: "portallist" | "portalrevoke",
  body: Record<string, unknown>,
  parts: readonly unknown[],
): Promise<{ ok: boolean; body: Record<string, unknown> | undefined }> {
  const key = await importLoginKey(String(env.DEVICE_LOGIN_HMAC_KEY)).catch(
    () => undefined,
  );
  if (key === undefined) throw new Error("no portal key");
  const header = await mintAssertion(
    key,
    parts,
    Date.now() + PORTAL_ASSERTION_MS,
  );
  return projectCall(env, project, route, body, header, PORTAL_HEADER);
}

export function projectCall(
  env: LoginEnv,
  project: string,
  route: "loginmint" | "revoke" | "portallist" | "portalrevoke",
  body: Record<string, unknown>,
  assertion?: string,
  assertionHeader = MINT_HEADER,
): Promise<{ ok: boolean; body: Record<string, unknown> | undefined }> {
  const projects = env.PROJECTS as DirectoryNamespace | undefined;
  return new Promise((resolve, reject) => {
    if (projects === undefined) return reject(new Error("no PROJECTS"));
    const timer = setTimeout(
      () => reject(new Error("sibling call timed out")),
      SIBLING_CALL_MS,
    );
    projects
      .get(projects.idFromName(project))
      .fetch(
        new Request(`https://project.internal/p/${project}/${route}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(assertion === undefined
              ? {}
              : { [assertionHeader]: assertion }),
          },
          body: JSON.stringify(body),
        }),
      )
      .then(async (response) => ({
        ok: response.ok,
        body: (await response.json().catch(() => undefined)) as
          Record<string, unknown> | undefined,
      }))
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

async function siblingMinter(
  env: LoginEnv,
  key: CryptoKey,
  project: string,
  identity: Who,
  device: Label,
) {
  const session = device.session ?? null;
  const { issuer, subject } = identity;
  const body = { device: device.label, session, issuer, subject };
  const claim = (op: string, ref: string) => [
    op,
    project,
    device.label,
    session,
    issuer,
    subject,
    ref,
  ];
  const header = await mintAssertion(
    key,
    claim("mint", ""),
    Date.now() + MINT_TTL_MS,
  );
  const nonce = header.slice(header.indexOf(".") + 1);
  return {
    async mint(): Promise<SiblingMint | undefined> {
      const { ok, body: reply } = await projectCall(
        env,
        project,
        "loginmint",
        body,
        header,
      );
      return ok &&
        reply?.ok === true &&
        typeof reply.id === "string" &&
        typeof reply.token === "string" &&
        typeof reply.expiresAt === "string"
        ? {
            project,
            id: reply.id,
            token: reply.token,
            expiresAt: reply.expiresAt,
          }
        : undefined;
    },
    async recover(): Promise<string | null | undefined> {
      const { ok, body: reply } = await projectCall(
        env,
        project,
        "loginmint",
        { ...body, recover: nonce },
        await mintAssertion(
          key,
          claim("recover", nonce),
          Date.now() + MINT_TTL_MS,
        ),
      );
      if (!ok || reply?.ok !== true) return undefined;
      return typeof reply.id === "string" ? reply.id : null;
    },
  };
}

async function mintSiblings(
  env: LoginEnv,
  key: CryptoKey,
  directory: DirectoryPort | undefined,
  project: string,
  identity: Who,
  device: Label,
  local: LoginMint,
  report: FanoutStatus[],
): Promise<{ done: SiblingMint[]; skipped: string[] }> {
  const owner = identity.subject === env.FORGE_OWNER_SUBJECT;
  const targets: string[] = [];
  const skipped: string[] = [];
  for (const other of admittedProjects(env)) {
    if (other === project) continue;
    const listed = owner
      ? true
      : directory === undefined
        ? undefined
        : await checkDeviceApproval(directory, other, identity).catch(
            () => undefined,
          );
    if (listed === true) targets.push(other);
    else if (listed === undefined) skipped.push(other);
  }
  const revoked = async (target: string, id: string) =>
    (await projectCall(env, target, "revoke", { id }).then(
      (answer) => answer.ok,
      () => false,
    ))
      ? ("revoked" as const)
      : ("revoke_failed" as const);
  const done: SiblingMint[] = [];
  for (const target of targets) {
    const sibling = await siblingMinter(env, key, target, identity, device);
    const minted = await sibling.mint().catch(() => undefined);
    if (minted !== undefined) {
      done.push(minted);
      continue;
    }
    const lost = await sibling.recover().catch(() => undefined);
    for (const earlier of done)
      report.push({
        project: earlier.project,
        status: await revoked(earlier.project, earlier.id),
      });
    try {
      local.revoke();
      report.unshift({ project, status: "revoked" });
    } catch {
      report.unshift({ project, status: "revoke_failed" });
    }
    report.push({
      project: target,
      status:
        typeof lost === "string"
          ? await revoked(target, lost)
          : lost === null
            ? "failed"
            : "revoke_failed",
    });
    for (const rest of [...targets.slice(done.length + 1), ...skipped])
      report.push({ project: rest, status: "skipped" });
    throw new Error("A sibling project mint failed");
  }
  return { done, skipped };
}

async function mintRoute(
  db: SqlDatabase,
  env: LoginEnv,
  key: CryptoKey,
  input: Record<string, unknown>,
  assertion: string | null,
  project: string,
  minter: LoginMinter,
): Promise<Response> {
  const { device, session, issuer, subject, recover } = input;
  const forbidden = () =>
    new ForgeFailure({
      code: "AUTH_FORBIDDEN",
      message: "The sibling mint assertion was refused",
      retry: "never",
    });
  if (
    typeof device !== "string" ||
    !DEVICE.test(device) ||
    (session !== null && !isLoginSession(session)) ||
    typeof issuer !== "string" ||
    typeof subject !== "string" ||
    (recover !== undefined && typeof recover !== "string") ||
    assertion === null ||
    !(await assertionHolds(
      key,
      assertion,
      [
        recover === undefined ? "mint" : "recover",
        project,
        device,
        session,
        issuer,
        subject,
        recover ?? "",
      ],
      Date.now(),
    ))
  )
    throw forbidden();
  const store = loginStore(db);
  if (typeof recover === "string")
    return reply(200, {
      ok: true,
      id: store.conditionalUpdate(
        (state) => (state as LoginState).mints?.[recover]?.id ?? null,
      ),
    });
  const permitted = async () =>
    issuer === env.CLERK_ISSUER &&
    (subject === env.FORGE_OWNER_SUBJECT ||
      (await canApproveDevice(directoryClient(env), project, {
        issuer,
        subject,
      })));
  if (!(await permitted())) throw forbidden();
  const nonce = assertion.slice(assertion.indexOf(".") + 1);
  if (!claimSingleUse(db, nonce)) throw forbidden();
  const minted = await minter({
    device,
    session,
    approver: await approverOf({ issuer, subject }),
  });
  store.conditionalUpdate((state) => {
    const row = (state as LoginState).mints?.[nonce];
    if (row !== undefined) row.id = minted.id;
  });
  if (!(await permitted())) {
    minted.revoke();
    throw forbidden();
  }
  return reply(200, {
    ok: true,
    id: minted.id,
    token: minted.token,
    device: minted.device,
    expiresAt: minted.expiresAt,
  });
}

/** Names the first missing setting login needs, or undefined when all are present. */
export function loginConfigGap(env: LoginEnv): string | undefined {
  if (
    typeof env.DEVICE_LOGIN_HMAC_KEY !== "string" ||
    !SECRET.test(env.DEVICE_LOGIN_HMAC_KEY) ||
    secretBytes(env.DEVICE_LOGIN_HMAC_KEY) === undefined
  )
    return "DEVICE_LOGIN_HMAC_KEY";
  return (
    ["CLERK_ISSUER", "FORGE_OWNER_SUBJECT", "CLERK_CLIENT_ID"] as const
  ).find((name) => typeof env[name] !== "string" || env[name] === "");
}

/** The secret's bytes, or undefined when it is not base64url of at least 32 bytes. */
function secretBytes(secret: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    const raw = Uint8Array.from(
      atob(secret.replaceAll("-", "+").replaceAll("_", "/")),
      (char) => char.charCodeAt(0),
    );
    return raw.length >= 32 ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** Imports the shared HMAC secret for the engine's user-code hashes. */
export async function importLoginKey(secret: string): Promise<CryptoKey> {
  const raw = secretBytes(secret);
  if (raw === undefined) throw new DeviceLoginFailure("unavailable");
  return crypto.subtle.importKey(
    "raw",
    raw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

interface Window {
  count: number;
  resetAt: number;
}
interface Admission {
  project: Window;
  addresses: Record<string, Window>;
}
export interface LoginState extends ChallengeState {
  highestGeneration?: number;
  admission?: Admission;
  previews?: Admission;
  mints?: Record<string, { id: string | null; at: number }>;
}

const EMPTY = JSON.stringify({ challenges: [], attempts: {} });

/** The engine's store: one row, read, changed and written back inside one synchronous transaction. */
export function loginStore(
  db: SqlDatabase,
  generation?: number,
): ChallengeStore & { highestGeneration(): number } {
  return {
    highestGeneration: () =>
      loginStore(db).conditionalUpdate(
        (state) => (state as LoginState).highestGeneration ?? 0,
      ),
    conditionalUpdate: (operation) =>
      db.transaction(() => {
        const present = db.get(TABLE_PROBE, [LOGIN]) !== undefined;
        const row = present
          ? db.get(`SELECT state FROM ${LOGIN} WHERE id=1`)
          : undefined;
        const before = row === undefined ? EMPTY : String(row.state);
        const state = JSON.parse(before) as LoginState;
        if (generation !== undefined) {
          if (generation < (state.highestGeneration ?? 0))
            throw new ForgeFailure({
              code: "AUTH_CONFIG_UNAVAILABLE",
              message:
                "The directory assignment generation is older than this project's accepted generation. Restore the current assignment before login.",
              retry: "never",
            });
          state.highestGeneration = generation;
        }
        const result = operation(state);
        // A refusal changes nothing, so it writes nothing.
        const after = JSON.stringify(state);
        if (after !== before) {
          if (!present) initializeLoginTables(db);
          db.run(
            `INSERT INTO ${LOGIN} (id, state) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET state=excluded.state`,
            [after],
          );
        }
        return result;
      }),
  };
}

/**
 * Counts one use in a fixed window per address and per project; `charge: false` only asks whether there
 * is room. It changes the given state only, so a caller can decide and charge inside one transaction.
 */
export function spend(
  state: LoginState,
  address: string,
  now: number,
  key: "admission" | "previews" = "admission",
  charge = true,
): boolean {
  const budget = state[key] ?? {
    project: { count: 0, resetAt: 0 },
    addresses: {},
  };
  const projectExpired = now >= budget.project.resetAt;
  const window = budget.addresses[address];
  const mine =
    window !== undefined && now >= window.resetAt ? undefined : window;
  const allowed =
    (projectExpired || budget.project.count < PROJECT_STARTS) &&
    (mine?.count ?? 0) < ADDRESS_STARTS;
  if (!charge) return allowed;
  for (const [key, window] of Object.entries(budget.addresses))
    if (now >= window.resetAt) delete budget.addresses[key];
  if (projectExpired) budget.project = { count: 0, resetAt: now + WINDOW_MS };
  if (allowed) {
    budget.project.count++;
    budget.addresses[address] = {
      count: (mine?.count ?? 0) + 1,
      resetAt: mine?.resetAt ?? budget.project.resetAt,
    };
  }
  state[key] = budget;
  return allowed;
}
/**
 * Admits one browser attempt (approve, deny or callback) if the project, the address and, when it is
 * known, the challenge each have room in their fixed window, and charges all of them in one step. A
 * refusal charges nothing and does not move a window. Run it with no await before the decision. A caller
 * with a complete bound proof (a live ticket or state with its own cookie) does not call it at all.
 */
export function browserAttempt(
  db: SqlDatabase,
  address: string,
  challenge: string | undefined,
  now: number,
): boolean {
  return db.transaction(() => {
    const present = db.get(TABLE_PROBE, [LIMITS]) !== undefined;
    const buckets: [string, number][] = [
      ["project", PROJECT_STARTS],
      [`address:${address}`, ADDRESS_STARTS],
      ...(challenge === undefined
        ? []
        : ([[`challenge:${challenge}`, ADDRESS_STARTS]] as [string, number][])),
    ];
    const full =
      present &&
      buckets.some(([bucket, cap]) => {
        const row = db.get(
          `SELECT count, reset_at FROM ${LIMITS} WHERE bucket=?`,
          [bucket],
        );
        return (
          row !== undefined &&
          now < Number(row.reset_at) &&
          Number(row.count) >= cap
        );
      });
    if (full) return false;
    if (!present) initializeLoginTables(db);
    db.run(`DELETE FROM ${LIMITS} WHERE reset_at<=?`, [now]);
    for (const [bucket] of buckets)
      db.run(
        `INSERT INTO ${LIMITS} (bucket, count, reset_at) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count=count+1`,
        [bucket, now + WINDOW_MS],
      );
    return true;
  });
}
const admit = (store: ChallengeStore, address: string, now: number) =>
  store.conditionalUpdate((state) => spend(state as LoginState, address, now));

const refusal = (error: LoginError, interval?: number) => ({
  ok: false as const,
  error,
  ...(interval === undefined ? {} : { interval }),
});
const STATUS: Partial<Record<LoginError, number>> = {
  rate_limited: 429,
  capacity_exceeded: 429,
  issuance_failed: 500,
  unavailable: 503,
};
const reply = (status: number, body: unknown): Response =>
  Response.json(body, { status, headers: NO_STORE });

export async function enrollment(
  db: SqlDatabase,
  env: LoginEnv,
  project: string,
  projectId: string | undefined,
) {
  if (env.FORGE_BINDING_SIGNING_KEY === undefined) return;
  const zone = await directoryClient(env)
    ?.projectZone?.(project)
    .catch(() => undefined);
  const kid = env.FORGE_BINDING_KID;
  if (
    !zone ||
    typeof zone.zoneId !== "string" ||
    !zone.zoneId.trim() ||
    !Number.isSafeInteger(zone.assignmentGeneration) ||
    zone.assignmentGeneration < 1 ||
    !projectId ||
    typeof kid !== "string" ||
    !kid.trim() ||
    typeof env.CLERK_REDIRECT_URI !== "string" ||
    typeof env.FORGE_BINDING_SIGNING_KEY !== "string"
  )
    throw new ForgeFailure({
      code: "AUTH_CONFIG_UNAVAILABLE",
      message:
        "Device binding configuration unavailable. Restore the issuer and assignment, then run forge auth login.",
      retry: "never",
    });
  if (
    !URL.canParse(env.CLERK_REDIRECT_URI) ||
    new URL(env.CLERK_REDIRECT_URI).protocol !== "https:"
  )
    throw new ForgeFailure({
      code: "AUTH_CONFIG_UNAVAILABLE",
      message: "Restore the HTTPS login callback and run forge auth login.",
      retry: "never",
    });
  const origin = new URL(env.CLERK_REDIRECT_URI).origin;
  const { zoneId, assignmentGeneration } = zone;
  const signingBytes = secretBytes(String(env.FORGE_BINDING_SIGNING_KEY));
  const invalidKey = () =>
    new ForgeFailure({
      code: "AUTH_CONFIG_UNAVAILABLE",
      message: "Restore a valid binding signing key before login.",
      retry: "never",
    });
  if (!signingBytes) throw invalidKey();
  const signingKey = await crypto.subtle
    .importKey("pkcs8", signingBytes, "Ed25519", true, ["sign"])
    .catch(() => {
      throw invalidKey();
    });
  const signingPublicKey = (await crypto.subtle.exportKey("jwk", signingKey)).x;
  const scope = {
    issuer: origin,
    kid,
    origin,
    project,
    projectId,
    zoneId,
    assignmentGeneration,
  };
  const fence = JSON.stringify({ ...scope, signingPublicKey });
  const isOwner = (identity: IdentityClaims) =>
    identity.issuer === env.CLERK_ISSUER &&
    identity.subject === env.FORGE_OWNER_SUBJECT &&
    identity.audience === env.CLERK_CLIENT_ID &&
    identity.agent === undefined;
  const homeStart = {
    isOwner,
    async grant(identity: IdentityClaims, action: HomeStart) {
      const ownerPrincipalId = await approverOf(identity);
      const issuedAt = Date.now();
      if (!isOwner(identity) || !(identity.expiresAt > issuedAt))
        throw new Error("Owner approval required");
      const grant = {
        ...action,
        origin,
        serviceProject: project,
        ownerPrincipalId,
        issuedAt,
        expiresAt: issuedAt + 60000,
      };
      const signature = await crypto.subtle.sign(
        "Ed25519",
        signingKey,
        canonicalStartGrant(grant),
      );
      if (
        (await enrollment(db, env, project, projectId))?.fence !== fence ||
        assignmentGeneration < loginStore(db).highestGeneration()
      )
        throw new Error("Device assignment changed");
      return encodeStartGrant(grant, new Uint8Array(signature));
    },
  };
  return {
    homeStart,
    zoneId,
    async fingerprint() {
      const raw = signingPublicKey && secretBytes(signingPublicKey);
      if (!raw) throw invalidKey();
      const hash = await crypto.subtle.digest("SHA-256", raw);
      return Array.from(new Uint8Array(hash), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
    },
    challengeScope: {
      projectId,
      zoneId,
      assignmentGeneration,
      kid,
      signingPublicKey,
    },
    fence,
    async sign(minted: LoginMint, principalId: string, deviceKeyId: string) {
      loginStore(db, assignmentGeneration).conditionalUpdate(() => undefined);
      const signed = await issueBinding(
        {
          ...scope,
          deviceId: minted.device,
          credentialId: minted.id,
          principalId,
          deviceKeyId,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.parse(minted.expiresAt) / 1000),
        },
        signingKey,
      );
      if (
        !signed.ok ||
        (await enrollment(db, env, project, projectId))?.fence !== fence ||
        assignmentGeneration < loginStore(db).highestGeneration()
      )
        throw new Error("Device assignment changed");
      return {
        signingPublicKey,
        binding: signed.value.binding,
        signature: Array.from(signed.value.signature),
      };
    },
  };
}

/** Runs one login route against the project database. The caller has checked the project is provisioned. */
export async function loginRoute(
  db: SqlDatabase,
  env: LoginEnv,
  route: "loginstart" | "loginpoll" | "loginmint",
  input: Record<string, unknown>,
  address: string | null,
  project: string,
  minter: LoginMinter = async ({ device, session, approver }) => {
    const token = await issueToken(
      db,
      {
        device,
        session,
        agent: null,
        harness: null,
        ttlMs: LOGIN_TTL_MS,
        approver,
      },
      Date.now(),
    );
    return {
      id: String(token.id),
      token: String(token.token),
      device: String(token.device),
      expiresAt: String(token.expiresAt),
      revoke: () => {
        revokeToken(db, String(token.id), Date.now());
      },
    };
  },
  assertion: string | null = null,
  incarnation?: string,
): Promise<Response> {
  if (!isAdmitted(env, project))
    throw new ForgeFailure({
      code: "AUTH_FORBIDDEN",
      message: "Login is not available for this project",
      retry: "never",
    });
  const startingHome = route === "loginstart" && input.homeStart !== undefined;
  const action = startingHome ? parseHomeStart(input.homeStart) : undefined;
  if (
    startingHome &&
    (!action ||
      input.session !== undefined ||
      input.fanout !== undefined ||
      (input.deviceKeyId !== undefined &&
        input.deviceKeyId !== action.deviceKeyId))
  )
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: "Provide one valid Home start without session or fanout.",
      retry: "never",
    });
  const unavailable = () =>
    new ForgeFailure({
      code: "AUTH_CONFIG_UNAVAILABLE",
      message: startingHome
        ? "Signed sign-in is not configured."
        : "Login configuration unavailable",
      retry: "never",
    });
  if (loginConfigGap(env) !== undefined) throw unavailable();
  const userCodeKey = await importLoginKey(
    String(env.DEVICE_LOGIN_HMAC_KEY),
  ).catch(() => {
    throw unavailable();
  });
  if (route === "loginmint" && env.FORGE_BINDING_SIGNING_KEY !== undefined)
    throw new ForgeFailure({
      code: "AUTH_FORBIDDEN",
      message: "Signed login requires device approval in this project.",
      retry: "never",
    });
  if (route === "loginmint")
    return mintRoute(db, env, userCodeKey, input, assertion, project, minter);
  const owner = {
    issuer: env.CLERK_ISSUER,
    subject: env.FORGE_OWNER_SUBJECT,
    audience: env.CLERK_CLIENT_ID,
  };
  const directory = directoryClient(env);
  const scope = await enrollment(db, env, project, incarnation).catch(
    (error: unknown) => {
      if (startingHome && error instanceof ForgeFailure) throw unavailable();
      throw error;
    },
  );
  if (startingHome && !scope) throw unavailable();
  const store = loginStore(db, scope?.challengeScope.assignmentGeneration);
  const report: FanoutStatus[] = [];
  const login = createDeviceLogin({
    ...(scope ? { homeStart: scope.homeStart } : {}),
    store,
    project,
    ...(incarnation === undefined
      ? {}
      : { incarnation: scope?.fence ?? incarnation }),
    userCodeKey,
    now: () => Date.now(),
    random: (length) => crypto.getRandomValues(new Uint8Array(length)),
    // Rechecked right before minting: only the configured owner, for the configured client, unexpired.
    issue: async (identity, device) => {
      const now = Date.now();
      const member = identity.subject !== owner.subject;
      if (
        identity.issuer !== owner.issuer ||
        identity.audience !== owner.audience ||
        !(identity.expiresAt > now) ||
        (member && !(await canApproveDevice(directory, project, identity)))
      )
        throw new Error("Identity may not approve devices");
      const principalId = await approverOf(identity);
      const minted = await minter({
        device: device.label,
        session: device.session ?? null,
        approver: principalId,
      });
      if (member && !(await canApproveDevice(directory, project, identity))) {
        minted.revoke();
        throw new Error("Identity may not approve devices");
      }
      let binding;
      if (scope) {
        try {
          if (
            !device.deviceKeyId ||
            device.fanout ||
            minted.device !== device.label
          )
            throw new Error("Invalid device");
          binding = await scope.sign(minted, principalId, device.deviceKeyId);
        } catch (error) {
          minted.revoke();
          throw error;
        }
      }
      const fanned =
        device.fanout === true && project === env.FORGE_CLOUD_PROJECT
          ? await mintSiblings(
              env,
              userCodeKey,
              directory,
              project,
              identity,
              device,
              minted,
              report,
            )
          : { done: [], skipped: [] };
      return JSON.stringify({
        format: "forge/device-credential/1",
        ...(binding ? { binding } : {}),
        id: minted.id,
        token: minted.token,
        device: minted.device,
        expiresAt: minted.expiresAt,
        ...(device.session === undefined ? {} : { session: device.session }),
        ...(device.fanout === true
          ? {
              projects: fanned.done.map(
                ({ project, id, token, expiresAt }) => ({
                  project,
                  id,
                  token,
                  expiresAt,
                }),
              ),
              ...(fanned.skipped.length === 0
                ? {}
                : { skipped: fanned.skipped }),
            }
          : {}),
      });
    },
  });
  if (route === "loginpoll") {
    const code = input.device_code;
    const result =
      typeof code === "string" && DEVICE_CODE.test(code)
        ? await login.poll(code)
        : refusal("invalid_grant");
    if (
      scope &&
      !result.ok &&
      (result.error === "issuance_failed" || result.error === "access_denied")
    )
      return reply(STATUS[result.error] ?? 400, {
        ...result,
        message:
          ("message" in result ? result.message : undefined) ??
          "Could not issue the approved device binding. Check the project assignment and run forge auth login again.",
      });
    return reply(
      result.ok ? 200 : (STATUS[result.error] ?? 400),
      result.ok && "grant" in result
        ? { ...result, format: "forge/home-start-grant/1" }
        : result.ok || report.length === 0
          ? result
          : { ...result, projects: report },
    );
  }
  const device = input.device;
  if (typeof device !== "string" || !DEVICE.test(device))
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: "device must be a short identifier",
      retry: "never",
    });
  if (
    input.fanout !== undefined &&
    (input.fanout !== true ||
      admittedProjects(env).length > MAX_FANOUT_PROJECTS + 1)
  )
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: "fanout must be true, for a cloud of at most 64 projects",
      retry: "never",
    });
  const session = input.session;
  if (session !== undefined && !isLoginSession(session))
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: "session must be an ASCII identifier of up to 200 characters",
      retry: "never",
    });
  const deviceKeyId = action?.deviceKeyId ?? input.deviceKeyId;
  if (
    scope &&
    (input.fanout ||
      typeof deviceKeyId !== "string" ||
      !/^[0-9a-f]{64}$/.test(deviceKeyId))
  )
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message:
        "Device approval requires one project and a device key. Update Forge and run forge auth login without fanout.",
      retry: "never",
    });
  const binding = session === undefined ? {} : { session };
  if (address === null || address === "")
    throw new ForgeFailure({
      code: "AUTH_FORBIDDEN",
      message: "Client address is unavailable",
      retry: "never",
    });
  if (!admit(store, await sha256(address), Date.now()))
    return reply(429, refusal("rate_limited"));
  try {
    const challenge = await login.start(
      {
        label: device,
        ...(scope && typeof deviceKeyId === "string" ? { deviceKeyId } : {}),
        ...binding,
        ...(input.fanout === true ? { fanout: true as const } : {}),
      },
      action,
    );
    return reply(200, {
      ok: true,
      ...challenge,
      ...(action ? { purpose: "forge/home-start/1" } : {}),
      ...(scope ? { scope: scope.challengeScope } : {}),
      verification_uri:
        project === env.FORGE_CLOUD_PROJECT
          ? "/device"
          : `/p/${project}/device`,
      project,
      device,
      ...binding,
    });
  } catch (error) {
    const storageError = storageFailure(error);
    if (storageError) throw storageError;
    const code =
      error instanceof DeviceLoginFailure ? error.code : "unavailable";
    return reply(STATUS[code] ?? 503, refusal(code));
  }
}
