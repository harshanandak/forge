import {
  composeAuth,
  configUnavailable,
  isOAuthRoute,
  ownerPolicy,
} from "../../auth/compose.ts";
import type { AuthorizationPort } from "../../../../src/ports/authorization.ts";
import { createOAuthAdapter, type OAuthOptions } from "./index.ts";
import {
  createWorker,
  isAdminRoute,
  auditRouteOf,
  refuseUnadmitted,
  routeOf,
  stripAgentHeaders,
  type ProjectForward,
} from "../../worker.ts";
import { Project as BaseProject, STATUS } from "../../project.ts";
import {
  DEVICE_POLICY,
  hasUnsupportedCallbackState,
  isDeviceCallback,
  isDeviceRoute,
  type DeviceBrowserOptions,
} from "../../auth/device-browser.ts";
import {
  isPromoteCallback,
  isPromoteRoute,
} from "../../auth/promote-browser.ts";
import type { ClockPort } from "../../../../src/ports/clock.ts";
import { OAuthConfigError, readOAuthConfig } from "./config.ts";
import {
  OAuthAuthorizationServer,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import {
  guardRegistration,
  guardAuthorizationStart,
  isLoopbackRedirect,
  REGISTRATION_LIMITS,
} from "./registration.ts";
import { clerkUpstream, productionOptions } from "./production.ts";
import { carriesPublisher, bearer, sha256, wellFormed } from "../../tokens.ts";
import { durableRedemption, type RedemptionNamespace } from "./redemption.ts";
import { isLoginRoute } from "../../auth/project-login.ts";
import {
  inviteConfigGap,
  isInviteCallback,
  isInviteRoute,
} from "../../auth/invite-browser.ts";
import * as webLogin from "../../auth/login-browser.ts";
import { inviteHome } from "../../web/invite.ts";
import { uninvited } from "../../web/landing.ts";
import { pageHeaders } from "../../web/shell.ts";
import { storageResponse } from "../../storage-failure.ts";
import { commandProject } from "../../issue-commands.ts";
import { isStatePath } from "../../state-access.ts";
import { boundedOAuthRequest } from "./body.ts";
import { revokeOAuth } from "./revocation.ts";
import { refreshPolicy } from "./refresh.ts";
import { composeGithub } from "../../github-compose.ts";
import { report } from "../../auth/report-session.ts";
import { record } from "./report-session-store.ts";
import { appUnavailable } from "../../report-http.ts";
import { reportRequest } from "../../report-app.ts";
import { directoryClient } from "../../auth/directory.ts";
import { siteResponse } from "../../web/site.ts";
import { clerkMcpRoute, type ClerkMcpPort } from "../../clerk-mcp.ts";
import { isAdmitted } from "../../v3-selector.ts";
import { writeAgentAudit } from "../../agent-audit.ts";
import { ingressFormatRefusal } from "../../format-guard.ts";
import type { AgentIdentity } from "../../../../src/ports/agent-identity.ts";
export { GrantState } from "./grant-state.ts";
export { CodeRedemption } from "./redemption.ts";
export { RegistrationLimiter } from "./registration.ts";
export { Directory } from "./directory.ts";
/** The Clerk upstream and durable redemption the project object needs for owner approval; absent when unconfigured. */
function deviceBrowser(env: unknown): DeviceBrowserOptions {
  const vars = (env ?? {}) as Readonly<Record<string, unknown>>;
  const directory = directoryClient(vars);
  const known = directory === undefined ? {} : { directory };
  try {
    const config = readOAuthConfig(
      vars,
      new URL(String(vars.CLERK_REDIRECT_URI)).origin,
    );
    const namespace = vars.CODE_REDEMPTION as RedemptionNamespace | undefined;
    return {
      upstream: clerkUpstream(config, {}, true),
      ...(typeof namespace?.idFromName === "function" &&
      typeof namespace.get === "function"
        ? { redemption: durableRedemption(namespace) }
        : {}),
      ...known,
    };
  } catch {
    return known;
  }
}
/** The deployed project object: the claim server, plus the browser approval of device logins. */
export class Project extends BaseProject {
  protected readonly github: ReturnType<typeof composeGithub>;
  constructor(
    ctx: ConstructorParameters<typeof BaseProject>[0],
    env?: unknown,
  ) {
    super(ctx, env, deviceBrowser(env));
    this.github = composeGithub(env);
  }
}
export interface WorkerDependencies {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  clock?: ClockPort;
  policy?: AuthorizationPort;
  forward?: ProjectForward;
  clerkMcp?: (
    env: Readonly<Record<string, unknown>>,
  ) => ClerkMcpPort | undefined;
}

type WorkerEnv = Parameters<ReturnType<typeof createWorker>["fetch"]>[1];

export function ownerForward(env: WorkerEnv): ProjectForward {
  return async (request, project, { principal }) => {
    if (principal.kind !== "person") throw new Error("Invalid principal");
    const identity = principal.identity;
    if (identity.agent !== undefined) {
      await writeAgentAudit(
        "web",
        auditRouteOf(new URL(request.url).pathname),
        "denied",
        identity.agent,
      );
      return Response.json(
        {
          ok: false,
          error: {
            code: "agent_session",
            message: "Agent sessions cannot use owner routes",
            retry: "never",
          },
        },
        { status: 403 },
      );
    }
    const headers = new Headers(request.headers);
    headers.set(
      "X-Forge-Owner",
      `oauth-owner:${await sha256(JSON.stringify([identity.issuer, identity.subject]))}`,
    );
    headers.set("X-Forge-Owner-Expires", String(identity.expiresAt));
    return env.PROJECTS.get(env.PROJECTS.idFromName(project)).fetch(
      new Request(request, { headers }),
    );
  };
}

export function composeOAuth(
  options: OAuthOptions,
  resource: string,
  policy?: AuthorizationPort,
  team?: AuthorizationPort,
  protocol?: (request: Request) => Promise<Response>,
) {
  const configured = {
    ...options,
    refresh: refreshPolicy(options),
    agentRefused: (agent: AgentIdentity) =>
      writeAgentAudit("web", "oauth-grant", "denied", agent),
  };
  const adapter = createOAuthAdapter(configured);
  return composeAuth(
    adapter,
    resource,
    policy,
    team,
    async (request) => {
      const path = new URL(request.url).pathname;
      if (
        request.method === "POST" &&
        ["/authorize", "/oauth/token", "/oauth/revoke"].includes(path)
      ) {
        const bounded = await boundedOAuthRequest(request);
        if (bounded instanceof Response)
          return path === "/oauth/revoke"
            ? Response.json(
                { error: "invalid_request" },
                { status: 400, headers: bounded.headers },
              )
            : bounded;
        request = bounded;
      }
      if (path === "/callback") return adapter.callback(request);
      if (path === "/oauth/token") return adapter.token(request);
      if (path === "/oauth/revoke")
        return revokeOAuth(request, options, adapter);
      if (protocol) return protocol(request);
      if (path === "/authorize") {
        try {
          if (request.method === "POST")
            return await adapter.consent(
              request,
              (await request.clone().formData()).get("allow") === "true",
            );
          if (request.method !== "GET") throw new Error("Invalid method");
          const response = await adapter.authorize(request);
          if (!response.ok) return response;
          const { handle, consent } = (await response.json()) as {
            handle: string;
            consent: ConsentDescription;
          };
          const escape = (value: string) =>
            value
              .replaceAll("&", "&amp;")
              .replaceAll("<", "&lt;")
              .replaceAll(">", "&gt;")
              .replaceAll('"', "&quot;")
              .replaceAll("'", "&#39;");
          const headers = new Headers(response.headers);
          headers.set("Content-Type", "text/html; charset=utf-8");
          headers.set("Cache-Control", "no-store");
          headers.set("X-Frame-Options", "DENY");
          headers.set(
            "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          );
          headers.set("Referrer-Policy", "no-referrer");
          return new Response(
            `<!doctype html><html lang="en"><meta charset="utf-8"><title>Authorize access</title><h1>Authorize ${escape(consent.clientName || consent.clientId)}</h1><p>Redirect: <code>${escape(consent.redirectUri)}</code></p>${isLoopbackRedirect(consent.redirectUri) ? "<p>This app runs on this computer.</p>" : ""}<form method="post" action="/authorize"><input type="hidden" name="handle" value="${escape(handle)}"><button name="allow" value="true">Allow</button><button name="allow" value="false">Deny</button></form></html>`,
            { headers },
          );
        } catch {
          return Response.json(
            { error: "invalid_request" },
            { status: 400, headers: { "Cache-Control": "no-store" } },
          );
        }
      }
      return configUnavailable("OAUTH_COMPOSITION");
    },
    // The port is supplied explicitly; adapter methods never imply this capability.
    options.codeRedemption,
  );
}

async function webPages(
  request: Request,
  env: Parameters<ReturnType<typeof createWorker>["fetch"]>[1],
): Promise<Response | undefined> {
  const site = siteResponse(request);
  if (site) return site;
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/invite" && request.method !== "POST") {
    const headers = new Headers(pageHeaders("no-store"));
    headers.set("Content-Security-Policy", DEVICE_POLICY);
    headers.set("Referrer-Policy", "no-referrer");
    if (request.method === "GET" || request.method === "HEAD")
      return new Response(request.method === "HEAD" ? null : inviteHome(), {
        headers,
      });
    headers.set("Allow", "GET, HEAD, POST");
    return new Response(uninvited("method_not_allowed"), {
      status: 405,
      headers,
    });
  }
  if (path === "/login" && request.method !== "POST")
    return webLogin.webLoginPage(request.method);
  if (
    webLogin.isWebLoginRoute(request) ||
    webLogin.isWebLoginCallback(request) ||
    isInviteRoute(request) ||
    isInviteCallback(request)
  ) {
    const project = env.FORGE_CLOUD_PROJECT;
    const gap =
      typeof project === "string" && project !== ""
        ? inviteConfigGap(env)
        : "FORGE_CLOUD_PROJECT";
    if (gap !== undefined) {
      void request.body?.cancel().catch(() => undefined);
      const login =
        webLogin.isWebLoginRoute(request) ||
        webLogin.isWebLoginCallback(request);
      return configUnavailable(
        gap,
        login
          ? "Sign-in configuration unavailable"
          : "Invite configuration unavailable",
      );
    }
    if (!isAdmitted(env, project) && !webLogin.isRecoveryRoute(request))
      return refuseUnadmitted(request);
    try {
      return await env.PROJECTS.get(
        env.PROJECTS.idFromName(String(project)),
      ).fetch(request);
    } catch (error) {
      return storageResponse(error, false, "reconcile_first", STATUS)!;
    }
  }
  return undefined;
}

export function createConfiguredWorker(
  protocol?: (request: Request) => Promise<Response>,
  input: WorkerDependencies = {},
) {
  const worker = createWorker();
  const dependencies = { ...input };
  return {
    async fetch(
      request: Request,
      env: Parameters<typeof worker.fetch>[1] &
        Readonly<Record<string, unknown>>,
    ) {
      if (
        carriesPublisher(request) ||
        ["inventory", "apply"].includes(routeOf(new URL(request.url).pathname))
      )
        return worker.fetch(request, env);
      request = stripAgentHeaders(request);
      const held = ingressFormatRefusal(request, env);
      if (held) return held;
      const url = new URL(request.url);
      const mcp = await clerkMcpRoute(
        request,
        env,
        dependencies.clerkMcp?.(env),
      );
      if (mcp) return mcp;
      const app = await report(request, env, () => {
        const cfg = readOAuthConfig(env, url.origin);
        const ns = env.CODE_REDEMPTION as RedemptionNamespace | undefined;
        if (!cfg.ownerSubject || !ns?.idFromName || !ns.get)
          throw new Error("Report configuration unavailable");
        return {
          ...cfg,
          owner: cfg.ownerSubject,
          now: () => dependencies.clock?.now() ?? Date.now(),
          upstream: clerkUpstream(cfg, dependencies),
          redemption: durableRedemption(ns),
          session: record.bind(null, ns),
          fetchReport: (project, issue, until) =>
            env.PROJECTS.get(env.PROJECTS.idFromName(project)).fetch(
              reportRequest(issue, until),
            ),
        };
      }).catch(appUnavailable);
      if (app) return app;
      const web = await webPages(request, env);
      if (web) return web;
      const path = url.pathname;
      const token = bearer(request);
      const projectRoute = routeOf(path);
      const opaqueAdmin =
        !isOAuthRoute(request) &&
        path.startsWith("/p/") &&
        !isLoginRoute(request) &&
        token !== undefined &&
        !wellFormed(token) &&
        isAdminRoute(projectRoute);
      if (
        hasUnsupportedCallbackState(url) ||
        isDeviceRoute(request) ||
        isDeviceCallback(request) ||
        isPromoteRoute(request, url) ||
        isPromoteCallback(request) ||
        commandProject(request) !== undefined ||
        isStatePath(request) ||
        (!isOAuthRoute(request) &&
          (!path.startsWith("/p/") ||
            isLoginRoute(request) ||
            !token ||
            wellFormed(token) ||
            (projectRoute.includes("/") && !opaqueAdmin)))
      )
        return worker.fetch(request, env);
      let config;
      try {
        config = readOAuthConfig(env, new URL(request.url).origin);
        const kv = env.OAUTH_KV;
        if (
          !kv ||
          !["get", "put", "delete", "list"].every(
            (key) => typeof (kv as Record<string, unknown>)[key] === "function",
          )
        ) {
          if (opaqueAdmin) return worker.fetch(request, env);
          return configUnavailable("OAUTH_KV");
        }
      } catch (error) {
        if (opaqueAdmin) return worker.fetch(request, env);
        return configUnavailable(
          error instanceof OAuthConfigError
            ? error.variable
            : "OAUTH_CONFIGURATION",
        );
      }
      if (
        !env.CODE_REDEMPTION ||
        !["idFromName", "get"].every(
          (key) =>
            typeof (env.CODE_REDEMPTION as Record<string, unknown>)[key] ===
            "function",
        )
      ) {
        if (opaqueAdmin) return worker.fetch(request, env);
        return configUnavailable(
          "CODE_REDEMPTION",
          "Atomic redemption unavailable",
        );
      }
      try {
        if (
          !env.GRANT_STATE ||
          !["idFromName", "get"].every(
            (key) =>
              typeof (env.GRANT_STATE as Record<string, unknown>)[key] ===
              "function",
          )
        ) {
          if (opaqueAdmin) return worker.fetch(request, env);
          return configUnavailable("GRANT_STATE");
        }
        const auth = composeOAuth(
          productionOptions(config, env, dependencies),
          config.resource,
          dependencies.policy ??
            ownerPolicy(config.issuer, config.ownerSubject),
          undefined,
          protocol,
        );
        if (!isOAuthRoute(request)) {
          return createWorker(
            auth,
            dependencies.forward ?? ownerForward(env),
            false,
            dependencies.clerkMcp,
          ).fetch(request, env);
        }
        if (path === "/authorize" && request.method === "GET") {
          const refusal = await guardAuthorizationStart(
            request,
            env.REGISTRATION_LIMITER,
          );
          if (refusal) return refusal;
        }
        if (
          ["/authorize", "/callback", "/oauth/token", "/oauth/revoke"].includes(
            path,
          )
        )
          return await auth.route(request);
        const refusal = await guardRegistration(
          request,
          env.REGISTRATION_LIMITER,
          config.namedRedirects,
        );
        if (refusal) return refusal;
        if (protocol) return await protocol(request);
        if (
          new URL(request.url).pathname ===
          "/.well-known/oauth-protected-resource"
        ) {
          if (!["GET", "HEAD"].includes(request.method))
            return Response.json(
              { error: { code: "METHOD_NOT_ALLOWED" } },
              { status: 405, headers: { Allow: "GET, HEAD" } },
            );
          return new Response(
            request.method === "HEAD"
              ? null
              : JSON.stringify({
                  resource: config.resource,
                  authorization_servers: [new URL(config.redirectUri).origin],
                }),
            { headers: { "Content-Type": "application/json" } },
          );
        }
        const server = new OAuthAuthorizationServer({
          issuer: new URL(config.redirectUri).origin,
          resources: [config.resource],
          clientIdMetadataDocumentEnabled: false,
          clientRegistrationEndpoint: "/register",
          clientRegistrationTTL: REGISTRATION_LIMITS.clientTTL,
        });
        const tasks: Promise<unknown>[] = [];
        const response = await server.fetch(request, env, {
          waitUntil: (task: Promise<unknown>) => {
            tasks.push(task);
          },
          passThroughOnException: () => {
            throw new Error("Unsupported passthrough");
          },
          props: {},
        });
        await Promise.all(tasks);
        if (
          path === "/.well-known/oauth-authorization-server" &&
          response.ok &&
          request.method === "GET"
        )
          return Response.json(
            {
              ...((await response.json()) as Record<string, unknown>),
              revocation_endpoint: new URL("/oauth/revoke", request.url).href,
              revocation_endpoint_auth_methods_supported: ["none"],
              grant_types_supported: ["authorization_code", "refresh_token"],
            },
            { headers: response.headers },
          );
        return new URL(request.url).pathname === "/register" && !response.ok
          ? Response.json(
              { error: "invalid_client_metadata" },
              { status: response.status },
            )
          : response;
      } catch {
        if (opaqueAdmin) return worker.fetch(request, env);
        return configUnavailable("OAUTH_PROTOCOL");
      }
    },
  };
}

export function createDefaultWorker(
  clerkMcp?: (
    env: Readonly<Record<string, unknown>>,
  ) => ClerkMcpPort | undefined,
) {
  const pilotWorker = createWorker(undefined, undefined, true, clerkMcp);
  return {
    async fetch(
      request: Request,
      env: Parameters<typeof pilotWorker.fetch>[1],
    ): Promise<Response> {
      if (carriesPublisher(request)) return pilotWorker.fetch(request, env);
      request = stripAgentHeaders(request);
      const held = ingressFormatRefusal(request, env);
      if (held) return held;
      const web = await webPages(request, env);
      if (web) return web;
      return pilotWorker.fetch(request, env);
    },
  };
}
export default createDefaultWorker();
