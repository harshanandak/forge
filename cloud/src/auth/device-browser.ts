// Owner approval of a device login in the browser. The owner types the user code on /device, picks
// Approve or Deny, and signs in through Clerk. The Clerk return reaches the project object, which
// checks the proof and the owner and gives the verified identity straight to the login engine.
// Nothing here issues a token: only the polling device ever receives one.
// This file declares the narrow shape it needs from the Clerk upstream and the redemption store;
// the adapter composition (adapters/workers-oauth) supplies them.
import { ForgeFailure } from "../../../src/contract/failure.ts";
import {
  isVerifiedIdentity,
  type IdentityResult,
} from "../../../src/ports/identity.ts";
import type { SqlDatabase } from "../../../src/ports/store.ts";
import { isProjectName, PROJECT_NAME } from "../project-name.ts";
import { writeAgentAudit } from "../agent-audit.ts";
import { same, sha256 } from "../tokens.ts";
import { escapeHtml, page as shellPage, pageHeaders } from "../web/shell.ts";
import { ownerPolicy } from "./compose.ts";
import { canApproveDevice, type DirectoryPort } from "./directory.ts";
import {
  createDeviceLogin,
  userCodeHash,
  type LoginError,
} from "./device-login.ts";
import {
  browserAttempt,
  importLoginKey,
  enrollment,
  loginConfigGap,
  loginStore,
  spend,
  type LoginEnv,
  type LoginState,
} from "./project-login.ts";

/** Every state this handler issues starts with this; no other OAuth state can (they are base64url). */
export const DEVICE_STATE_PREFIX = "forge-device.";
const COOKIE = "__Host-forge_device";
const STATE_TTL_MS = 900_000;
const UPSTREAM_STATE_TTL_MS = 600_000;
const MAX_PENDING_STATES = 256;
const PER_CHALLENGE = 3;
const bindName = (stateHash: string) =>
  `__Host-forge_device_${stateHash.slice(0, 24)}`;
const USER_CODE = /^[BCDFGHJKLMNPQRSTVWXYZ]{4}-[BCDFGHJKLMNPQRSTVWXYZ]{4}$/;

export interface DeviceUpstream {
  begin(state: string, verifier: string, fresh?: boolean): Promise<string>;
  verify(
    request: Request,
    now: number,
    verifier: string,
  ): Promise<IdentityResult & { readonly verifiedAudience?: string }>;
}
export interface DeviceBrowserOptions {
  readonly upstream?: DeviceUpstream;
  readonly redemption?: {
    claimOnce(codeHash: string, expiresAt: number): Promise<boolean>;
  };
  readonly directory?: DirectoryPort;
}
/** One browser's dealings with one challenge: first a preview with two tickets, then one decision. */
interface Pending {
  cookieHash: string;
  userHash: string;
  code: string;
  expiresAt: number;
  tickets?: { approve: string; deny: string };
  decided?: {
    home?: { projectPath: boolean };
    stateHash: string;
    bindHash: string;
    action: "approve" | "deny";
    verifier: string;
    code: string;
    expiresAt: number;
  };
}
type Held = LoginState & { browser?: Pending[] };

const DEVICE_PATH = new RegExp(
  `^(?:/p/(${PROJECT_NAME}))?/device(?:/(approve|deny))?$`,
);

export const deviceProjectOf = (pathname: string): string | undefined =>
  DEVICE_PATH.exec(pathname)?.[1];

export const deviceCallbackProject = (request: Request): string | undefined => {
  const states = new URL(request.url).searchParams.getAll("state");
  if (states.length !== 1) return undefined;
  const parts = states[0]!.split(".");
  if (parts.length < 3 || parts[0] !== "forge-device") return undefined;
  const project = parts.slice(1, -1).join(".");
  return isProjectName(project) ? project : undefined;
};

export const isDeviceRoute = (request: Request): boolean => {
  const match = DEVICE_PATH.exec(new URL(request.url).pathname);
  if (match === null) return false;
  return request.method === "GET"
    ? match[2] === undefined
    : request.method === "POST";
};
export const isDeviceCallback = (request: Request): boolean => {
  const url = new URL(request.url);
  return (
    request.method === "GET" &&
    url.pathname === "/callback" &&
    url.searchParams
      .getAll("state")
      .some((state) => state.startsWith(DEVICE_STATE_PREFIX))
  );
};

export const hasUnsupportedCallbackState = (url: URL): boolean =>
  url.pathname === "/callback" &&
  url.searchParams
    .getAll("state")
    .some(
      (state, _, states) =>
        state.includes(".") &&
        !state.startsWith(DEVICE_STATE_PREFIX) &&
        !(states.length === 1 && state.startsWith("forge-promote.")) &&
        !state.startsWith("forge-invite.") &&
        !state.startsWith("forge-login."),
    );

const SHELL_POLICY = pageHeaders("no-store")["Content-Security-Policy"];
const FAILED = {
  title: "Device login did not finish",
  message: "The browser could not finish this approval.",
  next: "Run forge auth login again in your terminal.",
} as const;
const RESULTS: Readonly<
  Record<string, { title: string; message: string; next: string }>
> = {
  approved: {
    title: "Device approved",
    message: "Your terminal can finish signing in now.",
    next: "Go back to your terminal.",
  },
  denied: {
    title: "Device denied",
    message: "This login was refused and no token was issued.",
    next: "Go back to your terminal.",
  },
  rate_limited: {
    title: "Too many attempts",
    message: "This browser or project asked too often in the last minute.",
    next: "Wait a minute, then run forge auth login again.",
  },
  access_denied: {
    title: "This sign-in did not finish",
    message: "The sign-in link is used, expired or not for this browser.",
    next: "Run forge auth login again in your terminal.",
  },
  invalid_request: {
    title: "This page did not finish",
    message: "The form arrived without its proof, so nothing changed.",
    next: "Run forge auth login again in your terminal.",
  },
  invalid_code: {
    title: "That code did not match",
    message: "The code is wrong, already used or expired.",
    next: "Check the code in your terminal, then run forge auth login again.",
  },
  invalid_user_code: {
    title: "That code did not match",
    message: "The code is wrong, already used or expired.",
    next: "Check the code in your terminal, then run forge auth login again.",
  },
  code_busy: {
    title: "This code is open elsewhere",
    message:
      "This code is already open in three other browsers. Finish the sign-in there, or run forge auth login again for a new code.",
    next: "Go back to your terminal.",
  },
  AUTH_INVALID: {
    title: "The sign-in could not be verified",
    message: "The identity proof was invalid, expired or for another app.",
    next: "Run forge auth login again in your terminal.",
  },
  AUTH_FORBIDDEN: {
    title: "This account cannot approve",
    message:
      "Approval needs the project owner or an active member, or the member list was unavailable.",
    next: "Sign in as the owner or a member, then run forge auth login again.",
  },
  agent_session: {
    title: "Agent sessions cannot approve devices",
    message:
      "This sign-in is an agent session. Forge does not mint a 30-day device token from it.",
    next: "Ask the user to approve this device in their own browser session.",
  },
  "Temporarily unavailable. Start a new login.": {
    title: "Temporarily unavailable",
    message: "The identity provider could not answer in time.",
    next: "Start a new login in your terminal.",
  },
};
export const DEVICE_POLICY = SHELL_POLICY.split("; ")
  .filter((directive) => !directive.startsWith("form-action"))
  .join("; ");
function devicePage(
  status: number,
  title: string,
  main: string,
  cookie?: string,
  description = "Approve a Forge device login in your browser.",
): Response {
  const headers = new Headers(pageHeaders("no-store"));
  headers.set("Content-Security-Policy", DEVICE_POLICY);
  if (cookie !== undefined) headers.set("Set-Cookie", cookie);
  return new Response(
    shellPage({
      title: `${title} · Forge`,
      description,
      main,
    }),
    { status, headers },
  );
}
const homePage = (status: number, title: string, content = "") =>
  devicePage(
    status,
    title,
    `<section class="device"><h1 class="h-lg">${escapeHtml(title)}</h1>${content}</section>`,
    undefined,
    "Review a one-time Forge Home start.",
  );
const result = (status: number, word: string) => {
  const shown = RESULTS[word] ?? FAILED;
  return devicePage(
    status,
    shown.title,
    `<section class="device"><h1 class="h-lg">${escapeHtml(shown.title)}</h1><p class="lede">${escapeHtml(shown.message)}</p><p><code class="result">${escapeHtml(word)}</code></p><p class="note">${escapeHtml(shown.next)}</p></section>`,
  );
};
const unavailable = (what: string) =>
  new ForgeFailure({
    code: "AUTH_CONFIG_UNAVAILABLE",
    message: `Device approval configuration unavailable: ${what}`,
    retry: "never",
  });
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
const noAddress = () =>
  new ForgeFailure({
    code: "AUTH_FORBIDDEN",
    message: "Client address is unavailable",
    retry: "never",
  });
const REFUSAL: Partial<Record<LoginError, number>> = {
  rate_limited: 429,
  unavailable: 503,
};

function place(
  rows: readonly Pending[],
  cookieHash: string,
  userHash: string,
  now: number,
  mode: "replace" | "add",
): Pending[] | "own" | "busy" | "full" {
  const live = rows.filter((row) => now < row.expiresAt);
  const own = live.find(
    (row) => same(row.cookieHash, cookieHash) && same(row.userHash, userHash),
  );
  if (own !== undefined && mode === "add") return "own";
  const kept = live.filter((row) => row !== own);
  if (
    kept.filter((row) => same(row.userHash, userHash)).length >= PER_CHALLENGE
  )
    return "busy";
  if (kept.length >= MAX_PENDING_STATES) return "full";
  return kept;
}

/** Serves one device browser request against the project database. The caller has checked the project is provisioned. */
export async function deviceRoute(
  db: SqlDatabase,
  env: LoginEnv,
  request: Request,
  project: string,
  options: DeviceBrowserOptions,
  body: string,
  incarnation?: string,
): Promise<Response> {
  const url = new URL(request.url);
  const deviceMatch = DEVICE_PATH.exec(url.pathname);
  const base = deviceMatch?.[1] === undefined ? "" : `/p/${deviceMatch[1]}`;
  const decided = deviceMatch?.[2];
  if (
    request.method === "GET" &&
    decided === undefined &&
    deviceMatch !== null
  ) {
    // A page cookie that is already well formed is kept, so a second tab does not break the first.
    const existing = cookieOf(request, COOKIE);
    const csrf =
      existing !== undefined && /^[A-Za-z0-9_-]{43}$/.test(existing)
        ? existing
        : token();
    const codes = url.searchParams.getAll("code");
    const code =
      codes.length === 1 && USER_CODE.test(codes[0]!) ? codes[0]! : "";
    return devicePage(
      200,
      "Approve a device",
      `<section class="device"><h1 class="h-lg">Approve a device</h1><p class="lede">Sign in to the terminal you are using. Nothing is shared until you approve.</p><p class="code-now">Code <code>${escapeHtml(code)}</code></p><form method="post" action="${base}/device"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><label class="field">Code <input class="input" name="code" value="${escapeHtml(code)}" autocomplete="off" required></label><button class="primary" type="submit">Continue</button></form></section>`,
      `${COOKIE}=${csrf}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=900`,
    );
  }
  if (loginConfigGap(env) !== undefined) throw unavailable("login");
  const userCodeKey = await importLoginKey(
    String(env.DEVICE_LOGIN_HMAC_KEY),
  ).catch(() => {
    throw unavailable("DEVICE_LOGIN_HMAC_KEY");
  });
  const form = new URLSearchParams(body);
  const callback = isDeviceCallback(request);
  const needsClerk = callback || decided !== undefined;
  if (needsClerk && env.CLERK_REDIRECT_URI !== `${url.origin}/callback`)
    throw unavailable("CLERK_REDIRECT_URI");
  const { upstream, redemption } = options;
  if (needsClerk && (upstream === undefined || redemption === undefined))
    throw unavailable("OAUTH_CONFIGURATION");
  // Every decision and callback needs a client address. It is an ingress-dependent quota signal only, never
  // proof of a person: same-zone Workers must be trusted or blocked at ingress, and no other header stands in.
  const address = request.headers.get("CF-Connecting-IP");
  if (needsClerk && (address === null || address === "")) throw noAddress();
  const scope = await enrollment(db, env, project, incarnation);
  const store = loginStore(db, scope?.challengeScope.assignmentGeneration);
  const scopedHash = (value: string) =>
    sha256(scope ? JSON.stringify([scope.fence, value]) : value);
  const login = createDeviceLogin({
    store,
    project,
    ...(incarnation === undefined
      ? {}
      : { incarnation: scope?.fence ?? incarnation }),
    userCodeKey,
    now: () => Date.now(),
    random: (length) => crypto.getRandomValues(new Uint8Array(length)),
    homeStart: {
      isOwner: (identity) =>
        scope !== undefined &&
        identity.issuer === env.CLERK_ISSUER &&
        identity.subject === env.FORGE_OWNER_SUBJECT,
      grant: () => Promise.reject(new Error("Approval never grants")),
    },
    issue: () => Promise.reject(new Error("Approval never issues")),
  });

  if (callback) {
    const states = url.searchParams.getAll("state");
    const stateHash = await sha256(states[0]!);
    const jar = cookieOf(request, bindName(stateHash));
    const [who, bound] = await Promise.all([
      sha256(address!),
      scopedHash(jar ?? ""),
    ]);
    const now = Date.now();
    // One step, no await: check the state, its live row and its own browser's cookie, and only then use
    // the state up. That complete proof skips the browser budgets; any other callback is one attempt, and
    // a refusal leaves every row as it was.
    const taken = store.conditionalUpdate((base) => {
      const state = base as Held;
      const row =
        states.length === 1
          ? (state.browser ?? []).find(
              (entry) =>
                entry.decided !== undefined &&
                now < entry.expiresAt &&
                same(entry.decided.stateHash, stateHash),
            )
          : undefined;
      // Only the browser that was sent to Clerk holds this transaction's own cookie.
      const owned =
        row !== undefined &&
        jar !== undefined &&
        same(row.decided!.bindHash, bound);
      if (!owned && !browserAttempt(db, who, row?.userHash, now))
        return "limited";
      if (!owned) return undefined;
      state.browser = state.browser!.filter(
        (entry) => entry !== row && now < entry.expiresAt,
      );
      return row.decided;
    });
    if (taken === "limited") return result(429, "rate_limited");
    if (taken === undefined) return result(400, "access_denied");
    const callbackRejection = (error: unknown) => {
      if (error instanceof ForgeFailure) throw error;
      return undefined;
    };
    // One Clerk code, one try: the durable claim comes before the proof is verified.
    const claimed = await redemption!
      .claimOnce(
        await sha256(`device-upstream:${taken.verifier}`),
        taken.expiresAt,
      )
      .catch(callbackRejection);
    const restart = () =>
      result(503, "Temporarily unavailable. Start a new login.");
    if (claimed === undefined) return restart();
    if (!claimed) return result(400, "access_denied");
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
      return restart();
    const at = Date.now();
    if (
      !proof.ok ||
      !isVerifiedIdentity(proof.identity) ||
      proof.identity.audience !== env.CLERK_CLIENT_ID ||
      !(at < proof.identity.expiresAt) ||
      at < proof.identity.authenticatedAt
    )
      return result(401, "AUTH_INVALID");
    if (proof.identity.agent !== undefined) {
      await writeAgentAudit(
        "web",
        `device.${taken.action}`,
        "denied",
        proof.identity.agent,
      );
      if (taken.home)
        return homePage(403, "Sign in as a person to review this Home start.");
      return result(403, "agent_session");
    }
    const decided = ownerPolicy(
      String(env.CLERK_ISSUER),
      String(env.FORGE_OWNER_SUBJECT),
    ).authorize({
      principal: { kind: "person", identity: proof.identity },
      project,
      action: `device.${taken.action}`,
      authority: "single-owner",
    });
    if (taken.home) {
      if (proof.identity.issuer !== env.CLERK_ISSUER)
        return result(401, "AUTH_INVALID");
      if (taken.action === "approve" && !decided.allowed)
        return homePage(403, "Only the owner can approve a Home start.");
    } else if (!decided.allowed) {
      const issuer = String(env.CLERK_ISSUER);
      const member =
        proof.identity.issuer === issuer &&
        (await canApproveDevice(options.directory, project, proof.identity));
      if (!member) return result(403, "AUTH_FORBIDDEN");
    }
    // The verified identity goes to the engine as it came, in this same execution.
    const decision = await login[taken.action](taken.code, proof.identity);
    if (taken.home) {
      if (decision.ok)
        return homePage(
          200,
          taken.action === "approve"
            ? "Approved. You can close this page."
            : "Denied. Nothing was started.",
        );
      if (decision.error === "expired_token")
        return homePage(
          400,
          "Home approval expired. Run forge serve up --approve again.",
        );
      if (decision.error === "access_denied")
        return homePage(
          403,
          "Sign in again on this page to approve the Home start.",
          `<p><a href="${taken.home.projectPath ? "/p/" + escapeHtml(project) : ""}/device">Enter the code again</a></p>`,
        );
    }
    return decision.ok
      ? result(200, taken.action === "approve" ? "approved" : "denied")
      : result(REFUSAL[decision.error] ?? 400, decision.error);
  }

  // The two POST routes below: same origin, and the cookie must match the form's proof.
  const csrf = form.get("csrf");
  const jar = cookieOf(request, COOKIE);
  if (decided !== undefined) {
    // A decision needs the single-use ticket this browser was given for this action at the preview, and
    // the challenge selector it was shown with it (a budget key, never authority). It then gets its own
    // cookie, so a planted or stolen page cookie cannot finish the redirect.
    const action = decided === "approve" ? "approve" : "deny";
    const selector = form.get("challenge") ?? "";
    const state = `${DEVICE_STATE_PREFIX}${project}.${token()}`;
    const [verifier, bind] = [token(), token()];
    const [who, ticketHash, jarHash, csrfHash, stateHash, bindHash] =
      await Promise.all([
        sha256(address!),
        scopedHash(`${action}:${form.get("ticket") ?? ""}`),
        sha256(jar ?? ""),
        sha256(csrf ?? ""),
        sha256(state),
        scopedHash(bind),
      ]);
    const trusted =
      request.headers.get("Origin") === url.origin &&
      !!csrf &&
      jar !== undefined &&
      same(jarHash, csrfHash) &&
      (action !== "approve" || form.get("confirm") === "yes");
    const now = Date.now();
    const chosen = store.conditionalUpdate((base) => {
      const held = base as Held;
      const challenge = held.challenges.find((entry) =>
        same(entry.userHash, selector),
      );
      const row = trusted
        ? (held.browser ?? []).find(
            (entry) =>
              entry.tickets !== undefined &&
              now < entry.expiresAt &&
              same(entry.tickets[action], ticketHash) &&
              same(entry.cookieHash, jarHash) &&
              same(entry.userHash, selector),
          )
        : undefined;
      // A complete bound proof is not a guess: it neither checks nor spends the browser budgets. Anything
      // else is one attempt, and a refusal writes no login state.
      if (
        row === undefined &&
        !browserAttempt(db, who, challenge?.userHash, now)
      )
        return "limited";
      if (row === undefined) return "refused";
      held.browser = held.browser!.filter((entry) => now < entry.expiresAt);
      delete row.tickets;
      row.expiresAt = now + UPSTREAM_STATE_TTL_MS;
      const home = challenge?.purpose !== undefined;
      row.decided = {
        ...(home
          ? { home: { projectPath: deviceMatch?.[1] !== undefined } }
          : {}),
        stateHash,
        bindHash,
        action,
        verifier,
        code: row.code,
        expiresAt: row.expiresAt,
      };
      return { home };
    });
    if (chosen === "limited") return result(429, "rate_limited");
    if (chosen === "refused") return result(400, "invalid_request");
    const location = await upstream!
      .begin(state, verifier, chosen.home)
      .catch(() => {
        throw unavailable("upstream");
      });
    return new Response(null, {
      status: 302,
      headers: {
        Location: location,
        "Cache-Control": "no-store",
        "Set-Cookie": `${bindName(stateHash)}=${bind}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=900`,
      },
    });
  }
  if (
    request.headers.get("Origin") !== url.origin ||
    !csrf ||
    jar === undefined ||
    !same(await sha256(jar), await sha256(csrf))
  )
    return result(400, "invalid_request");
  const cookieHash = await sha256(jar);
  if (address === null || address === "") throw noAddress();
  const typed = (form.get("code") ?? "").trim().toUpperCase();
  const code = /^[A-Z]{8}$/.test(typed)
    ? `${typed.slice(0, 4)}-${typed.slice(4)}`
    : typed;
  const tickets = { approve: token(), deny: token() };
  // Everything that awaits comes first. The budget, the lookup and the charge for a failure then run
  // as one synchronous step, so overlapping requests cannot all pass the budget before any is charged.
  const [who, hash, approveHash, denyHash] = await Promise.all([
    sha256(address),
    USER_CODE.test(code) ? userCodeHash(userCodeKey, code) : "",
    scopedHash(`approve:${tickets.approve}`),
    scopedHash(`deny:${tickets.deny}`),
  ]);
  const now = Date.now();
  const shown = store.conditionalUpdate((base) => {
    const state = base as Held;
    if (!spend(state, who, now, "previews", false))
      return { refused: "rate_limited" };
    const challenge = state.challenges.find(
      (row) =>
        row.status === "pending" &&
        now < row.expiresAt &&
        same(row.userHash, hash),
    );
    if (challenge === undefined) {
      spend(state, who, now, "previews", true);
      return { refused: "invalid_code" };
    }
    // One record per browser and challenge, a few per challenge, and a cap for the project.
    const kept = place(state.browser ?? [], cookieHash, hash, now, "replace");
    if (kept === "full") return { refused: "rate_limited" };
    if (typeof kept === "string") return { refused: "code_busy" };
    const row: Pending = {
      cookieHash,
      userHash: hash,
      code,
      expiresAt: now + STATE_TTL_MS,
      tickets: { approve: approveHash, deny: denyHash },
    };
    state.browser = [...kept, row];
    return {
      home: challenge.purpose?.action,
      device: challenge.deviceInfo.label,
      session: challenge.deviceInfo.session,
    };
  });
  if (shown.refused === "code_busy") return result(409, "code_busy");
  if ("refused" in shown)
    return result(shown.refused === "invalid_code" ? 400 : 429, shown.refused);
  const home = shown.home;
  if (home && !scope) throw unavailable("signing key");
  const consent =
    scope && !home
      ? ` I approve project <code>${escapeHtml(project)}</code> in organisation <code>${escapeHtml(scope.zoneId)}</code>. Signing key SHA-256 fingerprint: <code>${await scope.fingerprint()}</code>.`
      : "";
  const confirmation = home
    ? '<label class="check"><input type="checkbox" name="confirm" value="yes" required> I started this myself and the code and machine key match.</label>'
    : '<label class="check"><input type="checkbox" name="confirm" value="yes" required> I started this login myself, and this code matches the one in my terminal.' +
      consent +
      "</label>";
  const choice = (action: "approve" | "deny") =>
    `<form method="post" action="${base}/device/${action}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="ticket" value="${tickets[action]}"><input type="hidden" name="challenge" value="${escapeHtml(hash)}">${action === "approve" ? confirmation : ""}<button class="${action === "approve" ? "primary" : "secondary"}" type="submit">${action === "approve" ? (home ? "Approve once" : "Approve") : "Deny"}</button></form>`;
  if (home && scope) {
    const fact = (name: string, value: string) =>
      `<p class="fact">${name} <code>${escapeHtml(value)}</code></p>`;
    return homePage(
      200,
      "Start a Forge Home once?",
      [
        '<p class="lede">Only approve if you started this yourself and code and machine key match the terminal.</p>',
        fact("Home project", home.project),
        fact("Folder name", home.folderLabel),
        fact("Address", home.address),
        fact("Port", String(home.port)),
        fact("Run in", home.background ? "background" : "foreground"),
        fact(
          "Machine key",
          home.deviceKeyId.slice(0, 16).match(/.{4}/g)?.join(" ") ?? "",
        ),
        fact("Code", code),
        fact(
          "Service signing key SHA-256 fingerprint",
          await scope.fingerprint(),
        ),
        choice("approve"),
        choice("deny"),
      ].join(""),
    );
  }
  const session =
    shown.session === undefined
      ? ""
      : `<p class="fact">Session <code>${escapeHtml(shown.session)}</code></p>`;
  return devicePage(
    200,
    "Approve this device?",
    `<section class="device"><h1 class="h-lg">Approve this device?</h1><p class="lede">Only approve if you started this login and the code below matches your terminal.</p><p class="code-now">Code <code>${escapeHtml(code)}</code></p><p class="fact">Project <code>${escapeHtml(project)}</code></p><p class="fact">Device <code>${escapeHtml(shown.device)}</code></p>${session}${choice("approve")}${choice("deny")}</section>`,
  );
}
