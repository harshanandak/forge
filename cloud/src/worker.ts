// Routes /p/<projectId>/<route> to the Durable Object of that project. A project's claims live
// in exactly one object, so there is exactly one authority per project.
// Every request needs a bearer token. The admin routes (devices, revoke, status, dump, restore) are checked here against the
// ADMIN_TOKEN secret, before the project's object is touched; the others are checked by the object.
export { Project } from "./project.ts";
import { writeAgentAudit } from "./agent-audit.ts";
import {
  ADMIN_ROUTES,
  ORG_BIND_ROUTE,
  STATUS,
  validateUpgrade,
} from "./project.ts";
import { storageResponse } from "./storage-failure.ts";
import {
  carriesPublisher,
  bearer,
  same,
  sha256,
  wellFormed,
} from "./tokens.ts";
import type { Access, AuthComposition } from "./auth/compose.ts";
import { configUnavailable, isOAuthRoute } from "./auth/compose.ts";
import {
  deviceCallbackProject,
  deviceProjectOf,
  hasUnsupportedCallbackState,
  isDeviceCallback,
  isDeviceRoute,
} from "./auth/device-browser.ts";
import { isPromoteCallback, isPromoteRoute } from "./auth/promote-browser.ts";
import { commandProject, failed } from "./issue-commands.ts";
import { isStatePath, stateRoute } from "./state-access.ts";
import { PROJECT_NAME } from "./project-name.ts";
import { admittedProjects, isAdmitted } from "./v3-selector.ts";
import {
  isLoginRoute,
  loginConfigGap,
  MINT_HEADER,
  PORTAL_HEADER,
  type LoginEnv,
} from "./auth/project-login.ts";
import { clerkMcpRoute, type ClerkMcpPort } from "./clerk-mcp.ts";
import { ingressFormatRefusal } from "./format-guard.ts";
import { poppyRoute } from "./poppy.ts";

interface Env extends LoginEnv {
  readonly ADMIN_TOKEN?: string;
  readonly CLOUD_CUSTOMER_KEYS?: string;
  readonly CLOUD_KMS_ACCESS_KEY_ID?: string;
  readonly CLOUD_KMS_SECRET_ACCESS_KEY?: string;
  readonly FORGE_CLOUD_MIN_FORMAT_VERSION?: unknown;
  readonly PROJECTS: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}

const PATH = new RegExp(`^/p/(${PROJECT_NAME})/([a-z]+)(?:/([a-z]+))?$`);
const LEASE_ROUTES = new Set(["claim", "renew", "release", "holder", "sync"]);
const PUBLISHER_METHODS: ReadonlyMap<string, string> = new Map([
  ["inventory", "GET"],
  ["apply", "POST"],
]);
const NOT_ADMITTED: [string, string, number] = [
  "AUTH_FORBIDDEN",
  "Commands are for a device token on the admitted project",
  403,
];
const MEMBER_ADMIN_ROUTES = new Set([
  "publisher",
  "invites",
  "members",
  "invites/revoke",
  "members/revoke",
]);

export function isAdminRoute(route: string): boolean {
  return ADMIN_ROUTES.has(route);
}

export function auditRouteOf(pathname: string): string {
  const route = routeOf(pathname);
  return LEASE_ROUTES.has(route) || ADMIN_ROUTES.has(route) ? route : "unknown";
}

export function routeOf(pathname: string): string {
  const match = PATH.exec(pathname);
  if (match === null) return "";
  return match[3] === undefined ? match[2]! : `${match[2]}/${match[3]}`;
}

// A refusal drops the request body unread, so nothing reads the stream after the response is sent.
const unauthorized = (
  request: Request,
  code: string,
  message: string,
  status = 401,
  state = false,
): Response => {
  void request.body?.cancel().catch(() => undefined);
  return Response.json(
    state
      ? failed({ code, message, retry: "never" })
      : { ok: false, error: { code, message, retry: "never" } },
    { status },
  );
};

export function refuseUnadmitted(request: Request): Response {
  return unauthorized(request, ...NOT_ADMITTED);
}

async function holderAccepts(
  env: Env,
  project: string,
  presented: string,
): Promise<boolean> {
  try {
    const response = await env.PROJECTS.get(
      env.PROJECTS.idFromName(project),
    ).fetch(
      new Request(
        `https://project.internal/p/${project}/holder?subject=__forge_token_probe__`,
        { headers: { authorization: `Bearer ${presented}` } },
      ),
    );
    void response.body?.cancel().catch(() => undefined);
    return response.status === 200;
  } catch {
    return false;
  }
}

async function isForeignToken(
  env: Env,
  presented: string,
  own: string,
): Promise<boolean> {
  for (const other of admittedProjects(env)) {
    if (other === own) continue;
    if (await holderAccepts(env, other, presented)) return true;
  }
  return false;
}

const foreignRefusal: [string, string, number] = [
  "AUTH_FORBIDDEN",
  "The device token was issued for another project",
  403,
];

async function isAdmin(presented: string, secret?: string): Promise<boolean> {
  if (secret === undefined || secret === "") return false;
  const [a, b] = await Promise.all([sha256(presented), sha256(secret)]);
  return same(a, b);
}

const forgedAgentHeader = (name: string): boolean => {
  const lower = name.toLowerCase();
  return (
    lower === "agt" ||
    lower === "x-forge-agent" ||
    lower.startsWith("x-forge-agent-") ||
    lower === "x-forge-agt" ||
    lower.startsWith("x-forge-agt-") ||
    lower === "x-clerk-agent" ||
    lower.startsWith("x-clerk-agent-") ||
    lower === "x-clerk-agt" ||
    lower.startsWith("x-clerk-agt-")
  );
};

export function stripAgentHeaders(request: Request): Request {
  const headers = new Headers(request.headers);
  let stripped = false;
  for (const name of Array.from(headers.keys()))
    if (forgedAgentHeader(name)) {
      headers.delete(name);
      stripped = true;
    }
  return stripped ? new Request(request, { headers }) : request;
}

export function grantTokenShape(presented: string): boolean {
  const parts = presented.split(":");
  return parts.length === 3 && parts.every((part) => part !== "");
}

async function agentAdminAccess(
  auth: AuthComposition | undefined,
  request: Request,
  project: string,
  routeName: string,
  presented: string,
): Promise<Access | undefined> {
  const jwtParts = presented.split(".");
  const jwtShape =
    jwtParts.length === 3 && jwtParts.every((part) => part !== "");
  if (
    auth === undefined ||
    wellFormed(presented) ||
    !(grantTokenShape(presented) || jwtShape)
  )
    return undefined;
  try {
    return await auth.authorize(request, project, routeName);
  } catch {
    return undefined;
  }
}

const legacyWorker = {
  async fetch(
    request: Request,
    env: Env,
    auth?: AuthComposition,
    forward?: ProjectForward,
    pilot = false,
    clerkMcp?: (
      env: Readonly<Record<string, unknown>>,
    ) => ClerkMcpPort | undefined,
  ): Promise<Response> {
    const publishing = PATH.exec(new URL(request.url).pathname);
    const method = PUBLISHER_METHODS.get(publishing?.[2] ?? "");
    if (publishing && method && !publishing[3]) {
      const held = ingressFormatRefusal(request, env);
      if (held) return held;
      if (request.method !== method)
        return unauthorized(request, "UNKNOWN_COMMAND", "Unknown route", 404);
      const project = publishing[1]!;
      if (
        !isAdmitted(env, project) ||
        request.headers.has("X-Forge-Owner") ||
        request.headers.has("X-Forge-Owner-Expires")
      )
        return refuseUnadmitted(request);
      const token = bearer(request);
      if (!token)
        return unauthorized(
          request,
          "AUTH_REQUIRED",
          "A bearer token is required",
        );
      if (!token.startsWith("fpt_") || token === env.ADMIN_TOKEN)
        return unauthorized(
          request,
          "AUTH_FORBIDDEN",
          "Publisher login required",
          403,
        );
      try {
        return await env.PROJECTS.get(env.PROJECTS.idFromName(project)).fetch(
          stripAgentHeaders(request),
        );
      } catch (error) {
        return storageResponse(error, false, "safe", STATUS)!;
      }
    }
    if (carriesPublisher(request))
      return unauthorized(
        request,
        "AUTH_FORBIDDEN",
        "Publisher token refused",
        403,
      );
    request = stripAgentHeaders(request);
    if (
      request.headers.has(MINT_HEADER) ||
      request.headers.has(PORTAL_HEADER)
    ) {
      const headers = new Headers(request.headers);
      headers.delete(MINT_HEADER);
      headers.delete(PORTAL_HEADER);
      request = new Request(request, { headers });
    }
    const formatRefusal = ingressFormatRefusal(request, env);
    if (formatRefusal !== undefined) return formatRefusal;
    const poppy = poppyRoute(request, env);
    if (poppy) return poppy;
    const mcp = await clerkMcpRoute(request, env, clerkMcp?.(env));
    if (mcp) return mcp;
    // Commands are for a device token on the one admitted project. Refuse everything else first:
    // before owner headers are stripped, before OAuth is read and before any object is looked up.
    const state = isStatePath(request);
    const route = stateRoute(request);
    if (state && (route === undefined || request.method !== "POST"))
      return unauthorized(
        request,
        "UNKNOWN_COMMAND",
        "No such state route",
        404,
        true,
      );
    const target = route?.project ?? commandProject(request);
    if (target !== undefined) {
      const token = bearer(request);
      const refusal: [string, string, number] | undefined =
        !isAdmitted(env, target) ||
        request.headers.has("X-Forge-Owner") ||
        request.headers.has("X-Forge-Owner-Expires")
          ? NOT_ADMITTED
          : token === undefined
            ? ["AUTH_REQUIRED", "A bearer token is required", 401]
            : wellFormed(token)
              ? undefined
              : ["AUTH_FORBIDDEN", "Commands need a device token", 403];
      if (refusal) return unauthorized(request, ...refusal, state);
      let forwarded: Response;
      try {
        forwarded = await env.PROJECTS.get(
          env.PROJECTS.idFromName(target),
        ).fetch(request);
      } catch (error) {
        return storageResponse(error, true, "safe", STATUS)!;
      }
      if (
        forwarded.status === 401 &&
        token !== undefined &&
        (await isForeignToken(env, token, target))
      ) {
        void forwarded.body?.cancel().catch(() => undefined);
        return unauthorized(request, ...foreignRefusal, state);
      }
      return forwarded;
    }
    // Only an authorized forward may supply this header to the private Project binding.
    if (
      request.headers.has("X-Forge-Owner") ||
      request.headers.has("X-Forge-Owner-Expires")
    ) {
      const headers = new Headers(request.headers);
      headers.delete("X-Forge-Owner");
      headers.delete("X-Forge-Owner-Expires");
      request = new Request(request, { headers });
    }
    // The owner's device pages and their Clerk return reach the one admitted project, before OAuth routing.
    const url = new URL(request.url);
    if (hasUnsupportedCallbackState(url))
      return unauthorized(
        request,
        "UNKNOWN_COMMAND",
        "No such callback route",
        404,
      );
    if (isDeviceRoute(request) || isDeviceCallback(request)) {
      const project =
        deviceProjectOf(url.pathname) ??
        deviceCallbackProject(request) ??
        env.FORGE_CLOUD_PROJECT;
      const gap =
        typeof project === "string" && project !== ""
          ? loginConfigGap(env)
          : "FORGE_CLOUD_PROJECT";
      if (gap !== undefined) {
        void request.body?.cancel().catch(() => undefined);
        return configUnavailable(gap, "Device login configuration unavailable");
      }
      if (!isAdmitted(env, project))
        return unauthorized(request, ...NOT_ADMITTED);
      try {
        return await env.PROJECTS.get(
          env.PROJECTS.idFromName(String(project)),
        ).fetch(request);
      } catch (error) {
        return storageResponse(error, false, "reconcile_first", STATUS)!;
      }
    }
    if (isPromoteRoute(request, url) || isPromoteCallback(request)) {
      const project = env.FORGE_CLOUD_PROJECT;
      if (typeof project !== "string" || project === "")
        return configUnavailable(
          "FORGE_CLOUD_PROJECT",
          "Promotion approval configuration unavailable",
        );
      if (!isAdmitted(env, project)) return refuseUnadmitted(request);
      try {
        return await env.PROJECTS.get(
          env.PROJECTS.idFromName(String(project)),
        ).fetch(request);
      } catch (error) {
        return storageResponse(error, false, "reconcile_first", STATUS)!;
      }
    }
    if (isOAuthRoute(request))
      return auth?.route(request) ?? configUnavailable("OAUTH_COMPOSITION");
    const match = PATH.exec(url.pathname);
    const project = match?.[1];
    const routeName = routeOf(url.pathname);
    if (
      project === undefined ||
      (match![3] !== undefined && !isAdminRoute(routeName))
    )
      return Response.json(
        {
          ok: false,
          error: {
            code: "UNKNOWN_COMMAND",
            message: "Routes are /p/<projectId>/<route>",
            retry: "never",
          },
        },
        { status: 404 },
      );
    // Login routes are public and come before the bearer requirement. They reach the one admitted project
    // only, and only when login is configured, so no other name ever allocates an object.
    if (isLoginRoute(request)) {
      if (!isAdmitted(env, project))
        return unauthorized(
          request,
          "AUTH_FORBIDDEN",
          "Login is not available for this project",
          403,
        );
      const gap = loginConfigGap(env);
      if (gap !== undefined) {
        void request.body?.cancel().catch(() => undefined);
        return configUnavailable(gap, "Device login configuration unavailable");
      }
      try {
        return await env.PROJECTS.get(env.PROJECTS.idFromName(project)).fetch(
          request,
        );
      } catch (error) {
        return storageResponse(error, false, "reconcile_first", STATUS)!;
      }
    }
    const lease = LEASE_ROUTES.has(routeName);
    if (
      routeName !== "publisher" &&
      (pilot || !isAdminRoute(routeName)) &&
      !isAdmitted(env, project)
    )
      return refuseUnadmitted(request);
    const presented = bearer(request);
    if (presented === undefined)
      return unauthorized(
        request,
        "AUTH_REQUIRED",
        "A bearer token is required",
      );
    const memberAdminDevice =
      MEMBER_ADMIN_ROUTES.has(routeName) && wellFormed(presented);
    if (memberAdminDevice && !isAdmitted(env, project))
      return refuseUnadmitted(request);
    if (
      isAdminRoute(routeName) &&
      !memberAdminDevice &&
      !(await isAdmin(presented, env.ADMIN_TOKEN))
    ) {
      const agentAccess = await agentAdminAccess(
        auth,
        request,
        project,
        routeName,
        presented,
      );
      const identity =
        agentAccess?.principal.kind === "person"
          ? agentAccess.principal.identity
          : undefined;
      if (identity?.agent !== undefined) {
        await writeAgentAudit("admin", routeName, "denied", identity.agent);
        return unauthorized(
          request,
          "AUTH_FORBIDDEN",
          "Agent sessions cannot use admin routes",
          403,
        );
      }
      if (
        routeName !== ORG_BIND_ROUTE &&
        wellFormed(presented) &&
        (await isForeignToken(env, presented, project))
      )
        return unauthorized(request, ...foreignRefusal);
      return unauthorized(
        request,
        "AUTH_INVALID",
        "An admin token is required",
      );
    }
    if (routeName === "upgrade") {
      try {
        await validateUpgrade(request);
        if (request.method === "POST")
          request = new Request(request, { body: "{}" });
      } catch {
        return unauthorized(
          request,
          "INPUT_INVALID",
          "Invalid upgrade request",
          400,
        );
      }
    }
    const legacy = isAdminRoute(routeName) || wellFormed(presented);
    if (!legacy && auth === undefined)
      return unauthorized(request, "AUTH_INVALID", "Token is not valid");
    try {
      if (legacy) {
        const forwarded = await env.PROJECTS.get(
          env.PROJECTS.idFromName(project),
        ).fetch(request);
        if (
          forwarded.status === 401 &&
          wellFormed(presented) &&
          (await isForeignToken(env, presented, project))
        ) {
          void forwarded.body?.cancel().catch(() => undefined);
          return unauthorized(request, ...foreignRefusal);
        }
        return forwarded;
      }
      const access = await auth!.authorize(request, project, routeName);
      if (!access.decision.allowed || forward === undefined)
        return unauthorized(
          request,
          access.decision.allowed ? "AUTH_FORBIDDEN" : access.decision.code,
          "Access is not allowed",
          403,
        );
      return await forward(request, project, access);
    } catch (error) {
      void request.body?.cancel().catch(() => undefined);
      const retry =
        lease || request.method === "GET" ? "safe" : "reconcile_first";
      return storageResponse(error, false, retry, STATUS)!;
    }
  },
};

export type ProjectForward = (
  request: Request,
  project: string,
  access: Access,
) => Promise<Response>;
export function createWorker(
  auth?: AuthComposition,
  forward?: ProjectForward,
  pilot = false,
  clerkMcp?: (
    env: Readonly<Record<string, unknown>>,
  ) => ClerkMcpPort | undefined,
) {
  return {
    fetch: async (request: Request, env: Env) => {
      const result = await legacyWorker.fetch(
        request,
        env,
        auth,
        forward,
        pilot,
        clerkMcp,
      );
      if (
        ["publisher", "inventory", "apply"].includes(
          routeOf(new URL(request.url).pathname),
        )
      ) {
        const response = new Response(result.body, result);
        response.headers.set("Cache-Control", "no-store");
        return response;
      }
      return result;
    },
  };
}
export default createWorker(undefined, undefined, true);
