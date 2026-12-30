import { isServeProjectName, SERVE_PROJECT_NAME } from "./project-name.ts";

export const PATH: RegExp = new RegExp(
  `^/p/(${SERVE_PROJECT_NAME})/([a-z]+)(?:/([a-z]+))?$`,
);

export const ADMIN_ROUTES: ReadonlySet<string> = new Set([
  "devices",
  "revoke",
  "status",
  "dump",
  "export",
  "restore",
  "restore/verify",
  "restore/promote",
  "restore/resume",
  "upgrade",
  "provision",
  "hold",
]);

export const INVITE_REDEEM_ROUTE = "invites/redeem";

export const DIRECTORY_ROUTES: ReadonlySet<string> = new Set([
  "invites",
  "members",
  INVITE_REDEEM_ROUTE,
  "invites/revoke",
  "members/revoke",
]);

export const LEASE_ROUTES: ReadonlySet<string> = new Set([
  "claim",
  "renew",
  "release",
  "holder",
  "sync",
]);

export const MAX_LEASE_BODY: number = 8192;
export const MAX_COMMAND_BODY: number = 512 * 1024;
export const MAX_RESTORE_BODY: number = 2 * 1024 * 1024;

export type Route =
  | { readonly kind: "healthz" }
  | {
      readonly kind: "project";
      readonly project: string;
      readonly route: string;
      readonly state: boolean;
      readonly admin: boolean;
      readonly directory: boolean;
      readonly maxBody: number;
      readonly bodyCode: string;
    }
  | {
      readonly kind: "test-v3";
      readonly project: string;
      readonly route: string;
    }
  | { readonly kind: "unknown"; readonly state: boolean };

const LOGIN: RegExp = /^(?:login(?:start|poll)?|logout|oauth|auth)$/;
const BROWSER: ReadonlySet<string> = new Set([
  "login",
  "logout",
  "oauth",
  "promote",
  "promotion",
]);

export function bodyLimitFor(route: string, state: boolean): number {
  if (route === "restore") return MAX_RESTORE_BODY;
  if (
    route === "streams/append" ||
    route === "command" ||
    route === "mcp" ||
    state
  )
    return MAX_COMMAND_BODY;
  return MAX_LEASE_BODY;
}

export const isStreamRoute = (route: string): boolean =>
  route === "streams/append" || route === "streams/read";

export function parseRoute(
  method: string,
  pathname: string,
  streams = false,
): Route {
  if (pathname === "/healthz")
    return method === "GET"
      ? { kind: "healthz" }
      : { kind: "unknown", state: false };
  const state = /^\/p\/[^/]+\/state(?:\/|$)/.test(pathname);
  const probe = /^\/p\/([^/]+)\/test-v3(?:\/([a-z]+))?$/.exec(pathname);
  if (probe !== null)
    return isServeProjectName(probe[1])
      ? { kind: "test-v3", project: probe[1], route: probe[2] ?? "" }
      : { kind: "unknown", state };
  const match = PATH.exec(pathname);
  if (match === null || !isServeProjectName(match[1]))
    return { kind: "unknown", state };
  const route = match[3] === undefined ? match[2]! : `${match[2]}/${match[3]}`;
  if (
    (route === INVITE_REDEEM_ROUTE || route === "token/renew") &&
    method !== "POST"
  )
    return { kind: "unknown", state };
  if (BROWSER.has(match[2]!) || LOGIN.test(route))
    return { kind: "unknown", state };
  if (
    match[3] !== undefined &&
    route !== "token/renew" &&
    !(streams && method === "POST" && isStreamRoute(route)) &&
    !ADMIN_ROUTES.has(route) &&
    !DIRECTORY_ROUTES.has(route) &&
    !state
  )
    return { kind: "unknown", state };
  if (state && !/^state\/(?:read|commit)$/.test(route))
    return { kind: "unknown", state };
  return {
    kind: "project",
    project: match[1],
    route,
    state,
    admin: ADMIN_ROUTES.has(route),
    directory: DIRECTORY_ROUTES.has(route),
    maxBody: bodyLimitFor(route, state),
    bodyCode: route === "restore" ? "RESTORE_TOO_LARGE" : "INPUT_INVALID",
  };
}
