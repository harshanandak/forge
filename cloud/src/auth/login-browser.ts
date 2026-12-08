import { ForgeFailure } from "../../../src/contract/failure.ts";
import { isVerifiedIdentity } from "../../../src/ports/identity.ts";
import type { SqlDatabase } from "../../../src/ports/store.ts";
import { same, sha256 } from "../tokens.ts";
import { escapeHtml, page } from "../web/shell.ts";
import type { DeviceBrowserOptions } from "./device-browser.ts";
import {
  cookieOf,
  inviteHeaders,
  token,
  inviteConfigGap,
} from "./invite-browser.ts";
import {
  loginStore,
  spend,
  type LoginEnv,
  type LoginState,
} from "./project-login.ts";
export const WEB_LOGIN_STATE_PREFIX = "forge-login.";
const STATE_TTL_MS = 600_000;
const SESSION_TTL_MS = 28_800_000;
const MAX_PENDING_STATES = 256;
const MAX_SESSIONS = 512;
const SESSIONS_PER_PERSON = 5;
const SESSION_COOKIE = "__Host-forge_session";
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
    ["/portal", "/logout"].includes(path)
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
const portalHome = (subject: string) =>
  page({
    title: "Your devices · Forge",
    description: "Your Forge Cloud devices.",
    main: `<section class="device"><h1 class="h-lg">Your devices</h1><p class="lede">Signed in as <code>${escapeHtml(subject)}</code>.</p><p class="note">Device listing arrives next.</p><form method="post" action="/logout"><button type="submit">Sign out</button></form></section>`,
  });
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
export async function webLoginRoute(
  db: SqlDatabase,
  env: LoginEnv,
  request: Request,
  options: DeviceBrowserOptions,
  _body: string,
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
  if (url.pathname === "/portal") {
    if (request.method !== "GET" && request.method !== "HEAD")
      return refusal(405, "method_not_allowed", "GET, HEAD");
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
    return session === undefined
      ? redirect(303, "/login")
      : html(request.method, 200, portalHome(session.subject));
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
