import { ForgeFailure } from "../../../src/contract/failure.ts";
import {
  isVerifiedIdentity,
  type IdentityResult,
} from "../../../src/ports/identity.ts";
import type { SqlDatabase } from "../../../src/ports/store.ts";
import { writeAgentAudit } from "../agent-audit.ts";
import { same, sha256 } from "../tokens.ts";
import { pageHeaders } from "../web/shell.ts";
import { inviteRefusal, inviteSuccess } from "../web/invite.ts";
import { DEVICE_POLICY } from "./device-browser.ts";
import type { DirectoryPort } from "./directory.ts";
import {
  loginStore,
  spend,
  type LoginEnv,
  type LoginState,
} from "./project-login.ts";

export const INVITE_STATE_PREFIX = "forge-invite.";
const STATE_TTL_MS = 600_000;
const MAX_PENDING_STATES = 256;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const bindName = (stateHash: string) =>
  `__Host-forge_invite_${stateHash.slice(0, 24)}`;

export interface InviteUpstream {
  begin(state: string, verifier: string): Promise<string>;
  verify(
    request: Request,
    now: number,
    verifier: string,
  ): Promise<IdentityResult & { readonly verifiedAudience?: string }>;
}
export interface InviteBrowserOptions {
  readonly upstream?: InviteUpstream;
  readonly redemption?: {
    claimOnce(codeHash: string, expiresAt: number): Promise<boolean>;
  };
  readonly directory?: DirectoryPort;
}
interface PendingInvite {
  stateHash: string;
  bindHash: string;
  secret: string;
  verifier: string;
  expiresAt: number;
}
type Held = LoginState & { invites?: PendingInvite[] };

export const isInviteRoute = (request: Request): boolean =>
  new URL(request.url).pathname === "/invite";
export const isInviteCallback = (request: Request): boolean => {
  const url = new URL(request.url);
  return (
    request.method === "GET" &&
    url.pathname === "/callback" &&
    url.searchParams
      .getAll("state")
      .some((state) => state.startsWith(INVITE_STATE_PREFIX))
  );
};
export const inviteConfigGap = (env: LoginEnv): string | undefined =>
  (["CLERK_ISSUER", "CLERK_CLIENT_ID"] as const).find(
    (name) => typeof env[name] !== "string" || env[name] === "",
  );

const token = () =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const cookieOf = (request: Request, name: string) =>
  request.headers
    .get("Cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
const unavailable = (what: string) =>
  new ForgeFailure({
    code: "AUTH_CONFIG_UNAVAILABLE",
    message: `Invite configuration unavailable: ${what}`,
    retry: "never",
  });
const noAddress = () =>
  new ForgeFailure({
    code: "AUTH_FORBIDDEN",
    message: "Client address is unavailable",
    retry: "never",
  });

const inviteHeaders = (cookie?: string) => {
  const headers = new Headers(pageHeaders("no-store"));
  headers.set("Content-Security-Policy", DEVICE_POLICY);
  headers.set("Referrer-Policy", "no-referrer");
  if (cookie !== undefined) headers.set("Set-Cookie", cookie);
  return headers;
};
const html = (method: string, status: number, body: string, cookie?: string) =>
  new Response(method === "HEAD" ? null : body, {
    status,
    headers: inviteHeaders(cookie),
  });
const refusal = (status: number, reason: string) =>
  html("GET", status, inviteRefusal(reason));
const requireClerk = (
  env: LoginEnv,
  url: URL,
  options: InviteBrowserOptions,
): void => {
  const gap = inviteConfigGap(env);
  if (gap !== undefined) throw unavailable(gap);
  if (env.CLERK_REDIRECT_URI !== `${url.origin}/callback`)
    throw unavailable("CLERK_REDIRECT_URI");
  if (options.upstream === undefined || options.redemption === undefined)
    throw unavailable("OAUTH_CONFIGURATION");
  if (options.directory === undefined) throw unavailable("DIRECTORY");
};

export async function inviteRoute(
  db: SqlDatabase,
  env: LoginEnv,
  request: Request,
  options: InviteBrowserOptions,
  body: string,
  admitted?: (project: string, approver: string) => void,
): Promise<Response> {
  const url = new URL(request.url);
  requireClerk(env, url, options);
  const store = loginStore(db);
  const { upstream, redemption, directory } = options;

  if (isInviteCallback(request)) {
    const states = url.searchParams.getAll("state");
    const presented = states.length === 1 ? states[0]! : "";
    const stateHash = await sha256(presented);
    const jar = cookieOf(request, bindName(stateHash));
    const bound = await sha256(jar ?? "");
    const now = Date.now();
    const taken = store.conditionalUpdate((base) => {
      const held = base as Held;
      const row =
        states.length === 1 && presented.startsWith(INVITE_STATE_PREFIX)
          ? (held.invites ?? []).find(
              (entry) =>
                now < entry.expiresAt && same(entry.stateHash, stateHash),
            )
          : undefined;
      if (row === undefined) return "wrong_state";
      if (jar === undefined) return "missing_cookie";
      if (!same(row.bindHash, bound)) return "wrong_cookie";
      held.invites = (held.invites ?? []).filter(
        (entry) => entry !== row && now < entry.expiresAt,
      );
      return row;
    });
    if (taken === "wrong_state") return refusal(400, "wrong_state");
    if (taken === "missing_cookie") return refusal(400, "missing_cookie");
    if (taken === "wrong_cookie") return refusal(400, "wrong_cookie");
    const callbackRejection = (error: unknown) => {
      if (error instanceof ForgeFailure) throw error;
      return undefined;
    };
    const unavailablePage = () => refusal(503, "sign_in_unavailable");
    const claimed = await redemption!
      .claimOnce(
        await sha256(`invite-upstream:${taken.verifier}`),
        taken.expiresAt,
      )
      .catch(callbackRejection);
    if (claimed === undefined) return unavailablePage();
    if (!claimed) return refusal(400, "code_replayed");
    const proof = await upstream!
      .verify(request, Date.now(), taken.verifier)
      .catch(callbackRejection);
    if (
      !proof ||
      (!proof.ok && proof.reason === "unavailable") ||
      ("error" in proof &&
        (proof.error === "unavailable" ||
          proof.error === "timeout" ||
          proof.error === "upstream_error"))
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
      await writeAgentAudit("web", "invite", "denied", proof.identity.agent);
      return refusal(403, "agent_session");
    }
    const member = await directory!
      .redeemInvite(taken.secret, {
        issuer: proof.identity.issuer,
        subject: proof.identity.subject,
      })
      .catch(() => undefined);
    if (member !== undefined) admitted?.(member.project, member.approver);
    return member === undefined
      ? refusal(403, "invite_refused")
      : html("GET", 200, inviteSuccess());
  }

  const form = new URLSearchParams(body);
  const secrets = form.getAll("secret");
  if (secrets.length !== 1 || !SECRET.test(secrets[0]!))
    return refusal(400, "invalid_request");
  const site = request.headers.get("Sec-Fetch-Site");
  const origin = request.headers.get("Origin");
  const sameOrigin =
    site === null ? origin === url.origin : site === "same-origin";
  if (!sameOrigin) return refusal(400, "invalid_request");
  const address = request.headers.get("CF-Connecting-IP");
  if (address === null || address === "") throw noAddress();
  const state = INVITE_STATE_PREFIX + token();
  const [verifier, bind] = [token(), token()];
  const [stateHash, bindHash, who] = await Promise.all([
    sha256(state),
    sha256(bind),
    sha256(address),
  ]);
  const now = Date.now();
  const stored = store.conditionalUpdate((base) => {
    const held = base as Held;
    const live = (held.invites ?? []).filter((entry) => now < entry.expiresAt);
    if (!spend(held, who, now, "admission", false)) return "limited";
    if (live.length >= MAX_PENDING_STATES) return "full";
    spend(held, who, now);
    held.invites = [
      ...live,
      {
        stateHash,
        bindHash,
        secret: secrets[0]!,
        verifier,
        expiresAt: now + STATE_TTL_MS,
      },
    ];
    return "stored";
  });
  if (stored === "limited") return refusal(429, "rate_limited");
  if (stored !== "stored") return refusal(429, "invite_busy");
  const location = await upstream!.begin(state, verifier).catch(() => {
    throw unavailable("upstream");
  });
  const headers = inviteHeaders(
    `${bindName(stateHash)}=${bind}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`,
  );
  headers.set("Location", location);
  return new Response(null, { status: 302, headers });
}
export { cookieOf, inviteHeaders, token };
