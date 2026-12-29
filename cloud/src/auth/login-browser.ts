import { ForgeFailure } from "../../../src/contract/failure.ts";
import { isVerifiedIdentity } from "../../../src/ports/identity.ts";
import type { SqlDatabase } from "../../../src/ports/store.ts";
import { writeAgentAudit } from "../agent-audit.ts";
import { approverOf, same, sha256, type OwnedDevice } from "../tokens.ts";
import { escapeHtml, page } from "../web/shell.ts";
import type { DeviceBrowserOptions } from "./device-browser.ts";
import type { DirectoryIdentity } from "./directory.ts";
import {
  cookieOf,
  inviteHeaders,
  token,
  inviteConfigGap,
} from "./invite-browser.ts";
import {
  LOGIN,
  loginStore,
  spend,
  type LoginEnv,
  type LoginState,
} from "./project-login.ts";
export interface PortalProject {
  readonly project: string;
  readonly stale: boolean;
  readonly devices: readonly OwnedDevice[];
}
export type PortalRevokeStatus = "revoked" | "refused" | "stale" | "failed";
export interface PortalRevokeOutcome {
  readonly project: string;
  readonly status: PortalRevokeStatus;
  readonly count: number;
}
export interface WebLoginDevices {
  readonly ownProject: string;
  allowedProjects(
    approver: string,
    identity: DirectoryIdentity,
  ): Promise<readonly string[]>;
  listProjects(
    approver: string,
    now: number,
    allowed: readonly string[],
  ): Promise<readonly PortalProject[]>;
  revokeIn(
    project: string,
    id: string,
    approver: string,
    allowed: readonly string[],
  ): Promise<PortalRevokeStatus>;
  revokeAll(
    approver: string,
    allowed: readonly string[],
  ): Promise<readonly PortalRevokeOutcome[]>;
}

export const WEB_LOGIN_STATE_PREFIX = "forge-login.";
const STATE_TTL_MS = 600_000;
const SESSION_TTL_MS = 28_800_000;
const MAX_PENDING_STATES = 256;
const MAX_SESSIONS = 512;
const SESSIONS_PER_PERSON = 5;
const SESSION_COOKIE = "__Host-forge_session";
const SESSION_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const RECOVERY_PATHS = new Set([
  "/logout",
  "/portal/revoke",
  "/portal/revoke-all",
]);
export const LOGIN_SELECT = `SELECT state FROM ${LOGIN} WHERE id=1`;
const TOKEN_ID = /^[0-9a-f]{16}$/;
const COOKIE_FLAGS = "Path=/; Secure; HttpOnly; SameSite=Lax";
const bindName = (stateHash: string) =>
  `__Host-forge_login_${stateHash.slice(0, 24)}`;
type Expiring = { expiresAt: number };
type PendingLogin = Expiring & {
  stateHash: string;
  bindHash: string;
  verifier: string;
};
type WebSession = Expiring & {
  hash: string;
  issuer: string;
  subject: string;
};
type Held = LoginState & {
  webLogins?: PendingLogin[];
  webSessions?: WebSession[];
};
export const isWebLoginRoute = (request: Request): boolean => {
  const path = new URL(request.url).pathname;
  return (
    (request.method === "POST" && path === "/login") ||
    ["/portal", "/portal/revoke", "/portal/revoke-all", "/logout"].includes(
      path,
    )
  );
};
export const isWebLoginCallback = (request: Request): boolean => {
  const url = new URL(request.url);
  return (
    request.method === "GET" &&
    url.pathname === "/callback" &&
    url.searchParams
      .getAll("state")
      .some((state) => state.startsWith(WEB_LOGIN_STATE_PREFIX))
  );
};

const unavailable = (what: string) =>
  new ForgeFailure({
    code: "AUTH_CONFIG_UNAVAILABLE",
    message: `Sign-in configuration unavailable: ${what}`,
    retry: "never",
  });
const html = (method: string, status: number, body: string, cookie?: string) =>
  new Response(method === "HEAD" ? null : body, {
    status,
    headers: inviteHeaders(cookie),
  });
const redirect = (status: number, location: string, cookie?: string) => {
  const headers = inviteHeaders(cookie);
  headers.set("Location", location);
  return new Response(null, { status, headers });
};
const sessionCookie = (value: string, age: number) =>
  `${SESSION_COOKIE}=${value}; ${COOKIE_FLAGS}; Max-Age=${age}`;
const loginHome = () =>
  page({
    title: "Sign in · Forge",
    description: "Sign in to Forge Cloud.",
    main: `<section class="device"><h1 class="h-lg">Sign in</h1><p class="lede">Sign in with your Forge Cloud account to see your devices.</p><form method="post" action="/login"><button class="primary" type="submit">Sign in</button></form></section>`,
  });
const ownedDevice = (device: OwnedDevice, project: string): string => {
  const facts = device.naming
    .map(
      ([name, value]) =>
        `<p class="fact">${escapeHtml(name)} <code>${escapeHtml(value)}</code></p>`,
    )
    .join("");
  return `<form method="post" action="/portal/revoke"><input type="hidden" name="id" value="${escapeHtml(device.id)}"><input type="hidden" name="project" value="${escapeHtml(project)}"><p class="fact">Device <code>${escapeHtml(device.device)}</code></p>${facts}<p class="fact">Expires <code>${escapeHtml(device.expiresAt)}</code></p><label class="check"><input type="checkbox" name="confirm" value="yes" required> I no longer use this device.</label><button type="submit">Revoke</button></form>`;
};
const portalHome = (subject: string, projects: readonly PortalProject[]) => {
  const total = projects.reduce((sum, entry) => sum + entry.devices.length, 0);
  const sections = projects
    .map((entry) =>
      entry.stale
        ? `<section class="device"><h2>${escapeHtml(entry.project)} — stale</h2><p class="fact">This project could not be read, so its devices are not shown. They were not revoked.</p></section>`
        : `<section class="device"><h2>${escapeHtml(entry.project)}</h2>${entry.devices.map((device) => ownedDevice(device, entry.project)).join("")}</section>`,
    )
    .join("");
  return page({
    title: "Your devices · Forge",
    description: "Your Forge Cloud devices.",
    main: `<section class="device"><h1 class="h-lg">Your devices</h1><p class="lede">Signed in as <code>${escapeHtml(subject)}</code>.${total === 0 ? " No device is signed in to this account." : ""}</p>${sections}<form method="post" action="/portal/revoke-all"><label class="check"><input type="checkbox" name="confirm" value="yes" required> Revoke every device in every project.</label><button type="submit">Revoke all devices</button></form><form method="post" action="/logout"><button type="submit">Sign out</button></form></section>`,
  });
};
const portalRevokeAll = (outcomes: readonly PortalRevokeOutcome[]) => {
  const complete = outcomes.every((outcome) => outcome.status === "revoked");
  const heading = complete ? "Devices revoked" : "Not every device was revoked";
  const note = complete
    ? ""
    : `<p class="lede">Some projects could not be revoked. Check each project below and try again.</p>`;
  return page({
    title: `${heading} · Forge`,
    description: complete
      ? "Your Forge Cloud devices were revoked."
      : "Not every Forge Cloud device was revoked.",
    main: `<section class="device"><h1 class="h-lg">${heading}</h1>${note}${outcomes.map((outcome) => `<p class="fact"><code>${escapeHtml(outcome.project)}</code> ${escapeHtml(outcome.status)} (${outcome.count})</p>`).join("")}<p class="fact"><a href="/portal">Back to your devices</a></p></section>`,
  });
};
const noAccess = (method: string) =>
  html(
    method,
    403,
    page({
      title: "No access · Forge",
      description: "This account cannot see devices for this project.",
      main: `<section class="device"><h1 class="h-lg">No access</h1><p class="lede">This account cannot see or revoke devices for this project.</p><p class="note">Ask the project owner for an invite, then sign in again.</p></section>`,
    }),
  );
const deviceRefused = (method: string) =>
  html(
    method,
    400,
    page({
      title: "Device not revoked · Forge",
      description: "This device could not be revoked.",
      main: `<section class="device"><h1 class="h-lg">Device not revoked</h1><p class="lede">Nothing changed. That device is not one you can revoke.</p><form method="post" action="/logout"><button type="submit">Sign out</button></form></section>`,
    }),
  );
const refusal = (status: number, reason: string, allow?: string) => {
  const response = html(
    "GET",
    status,
    page({
      title: "Sign-in did not finish · Forge",
      description: "This Forge Cloud sign-in cannot finish.",
      main: `<section class="device"><h1 class="h-lg">Sign-in did not finish</h1><p class="lede">Nothing changed. You can start again when the problem is fixed.</p><code class="result">${escapeHtml(reason)}</code></section>`,
    }),
  );
  if (allow !== undefined) response.headers.set("Allow", allow);
  return response;
};
export function webLoginPage(method: string): Response {
  if (method === "GET" || method === "HEAD")
    return html(method, 200, loginHome());
  return refusal(405, "method_not_allowed", "GET, HEAD, POST");
}
const sameOrigin = (request: Request, url: URL) => {
  const site = request.headers.get("Sec-Fetch-Site");
  const origin = request.headers.get("Origin");
  return site === null ? origin === url.origin : site === "same-origin";
};
export const isRecoveryPath = (pathname: string): boolean =>
  RECOVERY_PATHS.has(pathname);
export const isRecoveryRoute = (request: Request): boolean => {
  const url = new URL(request.url);
  return (
    request.method === "POST" &&
    RECOVERY_PATHS.has(url.pathname) &&
    sameOrigin(request, url) &&
    SESSION_TOKEN.test(cookieOf(request, SESSION_COOKIE) ?? "")
  );
};
export async function hasLiveWebSession(
  db: SqlDatabase | undefined,
  request: Request,
): Promise<boolean> {
  if (db === undefined) return false;
  const presented = cookieOf(request, SESSION_COOKIE);
  if (presented === undefined || !SESSION_TOKEN.test(presented)) return false;
  const hash = await sha256(presented);
  const row = db.get(LOGIN_SELECT);
  if (row === undefined) return false;
  const held = JSON.parse(String(row.state)) as Held;
  const now = Date.now();
  return (held.webSessions ?? []).some(
    (entry) => now < entry.expiresAt && same(entry.hash, hash),
  );
}
export async function webLoginRoute(
  db: SqlDatabase,
  env: LoginEnv,
  request: Request,
  options: DeviceBrowserOptions,
  body: string,
  devices: WebLoginDevices,
): Promise<Response> {
  const url = new URL(request.url);
  const gap = inviteConfigGap(env);
  if (gap !== undefined) throw unavailable(gap);
  if (env.CLERK_REDIRECT_URI !== `${url.origin}/callback`)
    throw unavailable("CLERK_REDIRECT_URI");
  const { upstream, redemption } = options;
  if (upstream === undefined || redemption === undefined)
    throw unavailable("OAUTH_CONFIGURATION");
  const store = loginStore(db);
  if (isWebLoginCallback(request)) {
    const states = url.searchParams.getAll("state");
    const presented = states.length === 1 ? states[0]! : "";
    const stateHash = await sha256(presented);
    const jar = cookieOf(request, bindName(stateHash));
    const bound = await sha256(jar ?? "");
    const now = Date.now();
    const taken = store.conditionalUpdate((base) => {
      const held = base as Held;
      const row =
        states.length === 1 && presented.startsWith(WEB_LOGIN_STATE_PREFIX)
          ? (held.webLogins ?? []).find(
              (entry) =>
                now < entry.expiresAt && same(entry.stateHash, stateHash),
            )
          : undefined;
      if (row === undefined) return "wrong_state";
      if (jar === undefined) return "missing_cookie";
      if (!same(row.bindHash, bound)) return "wrong_cookie";
      held.webLogins = (held.webLogins ?? []).filter(
        (entry) => entry !== row && now < entry.expiresAt,
      );
      return row;
    });
    if (typeof taken === "string") return refusal(400, taken);
    const callbackRejection = (error: unknown) => {
      if (error instanceof ForgeFailure) throw error;
      return undefined;
    };
    const unavailablePage = () => refusal(503, "sign_in_unavailable");
    const claimed = await redemption
      .claimOnce(
        await sha256(`login-upstream:${taken.verifier}`),
        taken.expiresAt,
      )
      .catch(callbackRejection);
    if (claimed === undefined) return unavailablePage();
    if (!claimed) return refusal(400, "code_replayed");
    const proof = await upstream
      .verify(request, Date.now(), taken.verifier)
      .catch(callbackRejection);
    const down: unknown[] = ["unavailable", "timeout", "upstream_error"];
    if (
      !proof ||
      (!proof.ok && proof.reason === "unavailable") ||
      ("error" in proof && down.includes(proof.error))
    )
      return unavailablePage();
    const at = Date.now();
    if (
      !proof.ok ||
      !isVerifiedIdentity(proof.identity) ||
      proof.identity.issuer !== env.CLERK_ISSUER ||
      proof.identity.audience !== env.CLERK_CLIENT_ID ||
      !(at < proof.identity.expiresAt) ||
      at < proof.identity.authenticatedAt
    )
      return refusal(401, "sign_in_failed");
    if (proof.identity.agent !== undefined) {
      await writeAgentAudit("web", "login", "denied", proof.identity.agent);
      return refusal(403, "agent_session");
    }
    const id = token();
    const hash = await sha256(id);
    const { issuer, subject } = proof.identity;
    const row = { hash, issuer, subject, expiresAt: at + SESSION_TTL_MS };
    store.conditionalUpdate((base) => {
      const held = base as Held;
      const live = (held.webSessions ?? []).filter((s) => at < s.expiresAt);
      const dropped = live
        .filter((s) => s.issuer === issuer && s.subject === subject)
        .slice(0, 1 - SESSIONS_PER_PERSON);
      held.webSessions = [...live.filter((s) => !dropped.includes(s)), row];
      return true;
    });
    return redirect(303, "/portal", sessionCookie(id, 28_800));
  }
  if (
    url.pathname === "/portal" ||
    url.pathname === "/portal/revoke" ||
    url.pathname === "/portal/revoke-all"
  ) {
    const revoking = url.pathname !== "/portal";
    if (
      revoking
        ? request.method !== "POST"
        : request.method !== "GET" && request.method !== "HEAD"
    )
      return refusal(
        405,
        "method_not_allowed",
        revoking ? "POST" : "GET, HEAD",
      );
    if (revoking && !sameOrigin(request, url))
      return refusal(400, "invalid_request");
    const presented = cookieOf(request, SESSION_COOKIE);
    if (presented === undefined) return redirect(303, "/login");
    const hash = await sha256(presented);
    const now = Date.now();
    const session = store.conditionalUpdate((base) => {
      const held = base as Held;
      return (held.webSessions ?? []).find(
        (entry) => now < entry.expiresAt && same(entry.hash, hash),
      );
    });
    if (session === undefined) return redirect(303, "/login");
    const owner =
      session.issuer === String(env.CLERK_ISSUER) &&
      session.subject === String(env.FORGE_OWNER_SUBJECT);
    const approver = await approverOf(session);
    const allowed = await devices.allowedProjects(approver, session);
    if (!owner && allowed.length === 0) return noAccess(request.method);
    if (url.pathname === "/portal/revoke-all") {
      const form = new URLSearchParams(body);
      if (form.get("confirm") !== "yes") return refusal(400, "invalid_request");
      const outcomes = await devices.revokeAll(approver, allowed);
      const status =
        outcomes.length === 0 ||
        outcomes.some((outcome) => outcome.status === "revoked")
          ? 200
          : 503;
      return html(request.method, status, portalRevokeAll(outcomes));
    }
    if (revoking) {
      const form = new URLSearchParams(body);
      const id = form.get("id") ?? "";
      if (form.get("confirm") !== "yes" || !TOKEN_ID.test(id))
        return refusal(400, "invalid_request");
      const project = form.get("project") || devices.ownProject;
      const status = await devices.revokeIn(project, id, approver, allowed);
      if (status === "revoked") return redirect(303, "/portal");
      if (status === "refused") return deviceRefused(request.method);
      return refusal(503, "project_unavailable");
    }
    return html(
      request.method,
      200,
      portalHome(
        session.subject,
        await devices.listProjects(approver, Date.now(), allowed),
      ),
    );
  }
  if (url.pathname === "/logout") {
    if (request.method !== "POST")
      return refusal(405, "method_not_allowed", "POST");
    if (!sameOrigin(request, url)) return refusal(400, "invalid_request");
    const presented = cookieOf(request, SESSION_COOKIE);
    if (presented === undefined)
      return redirect(303, "/", sessionCookie("", 0));
    const hash = await sha256(presented);
    store.conditionalUpdate((base) => {
      const held = base as Held;
      held.webSessions = (held.webSessions ?? []).filter(
        (entry) => !same(entry.hash, hash),
      );
      return true;
    });
    return redirect(303, "/", sessionCookie("", 0));
  }
  if (!sameOrigin(request, url)) return refusal(400, "invalid_request");
  const address = request.headers.get("CF-Connecting-IP");
  if (address === null || address === "")
    throw new ForgeFailure({
      code: "AUTH_FORBIDDEN",
      message: "Client address is unavailable",
      retry: "never",
    });
  const state = WEB_LOGIN_STATE_PREFIX + token();
  const [verifier, bind] = [token(), token()];
  const [stateHash, bindHash, who] = await Promise.all([
    sha256(state),
    sha256(bind),
    sha256(address),
  ]);
  const now = Date.now();
  const stored = store.conditionalUpdate((base) => {
    const held = base as Held;
    const live = (held.webLogins ?? []).filter(
      (entry) => now < entry.expiresAt,
    );
    if (!spend(held, who, now, "admission", false)) return "limited";
    const sessions = (held.webSessions ?? []).filter((s) => now < s.expiresAt);
    if (live.length >= MAX_PENDING_STATES || sessions.length >= MAX_SESSIONS)
      return "full";
    spend(held, who, now);
    held.webLogins = [
      ...live,
      { stateHash, bindHash, verifier, expiresAt: now + STATE_TTL_MS },
    ];
    return "stored";
  });
  if (stored === "limited") return refusal(429, "rate_limited");
  if (stored !== "stored") return refusal(429, "login_busy");
  const location = await upstream.begin(state, verifier).catch(() => {
    throw unavailable("upstream");
  });
  return redirect(
    302,
    location,
    `${bindName(stateHash)}=${bind}; ${COOKIE_FLAGS}; Max-Age=600`,
  );
}
