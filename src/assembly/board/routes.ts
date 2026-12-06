import type { Actor } from "../../generated/types.ts";
import type {
  BoardHttpListener,
  BoardHttpResponse,
} from "../../ports/board-http.ts";
import { ScopeInvalid, scopeCaller } from "./access.ts";
import { authorityRequired, boardError } from "./errors.ts";

export type BoardPrincipal = `forge:${"person" | "agent"}:${string}`;
export type BoardPermission =
  "read" | "post" | "react" | "label" | "sync" | "manage";

export interface BoardIdentity {
  readonly actor: string;
  readonly principal: BoardPrincipal;
  readonly kind: "person" | "agent";
  readonly handle: string;
  readonly name: string;
  readonly avatar: string | null;
  readonly profile: string | null;
  readonly via?: { name: string; environment: string | null };
  readonly expiresAt: string | null;
  readonly can: Readonly<Record<string, readonly BoardPermission[]>>;
}

export interface BoardCaller {
  readonly actor: Actor;
  readonly me: BoardIdentity;
  allows(permission: BoardPermission, channel: string): boolean;
}

export interface BoardRouteRequest {
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: Uint8Array;
  readonly signal: AbortSignal;
}

export interface BoardRoute {
  readonly method: "GET" | "POST";
  readonly path: RegExp;
  handle(
    request: BoardRouteRequest,
    caller: BoardCaller,
  ): BoardHttpResponse | Promise<BoardHttpResponse>;
}

export type BoardAuthenticator = (
  headers: Headers,
) => BoardCaller | undefined | Promise<BoardCaller | undefined>;

export function forgePrincipal(actor: Actor): BoardPrincipal {
  return `forge:${actor.kind === "human" ? "person" : "agent"}:${actor.id}`;
}

const pendingRoutes = {
  GET: {
    no_scheduler: /^\/schedules$/,
    no_grants: /^\/grants(?:\/explain)?$/,
    no_schemas: /^\/schemas(?:\/[^/]+)?$/,
    no_files: /^\/attachments\/[^/]+$/,
    no_tasks: /^\/tasks(?:\/batch\/[^/]+)?$/,
    no_managed_sync: /^\/syncs$/,
    not_implemented:
      /^\/(?:channels|messages(?:\/[^/]+(?:\/sync)?)?|threads|links|posts\/[^/]+|inbox\/[^/]+(?:\/next)?|sync\/(?:threads\/[^/]+|find|copies)|sources\/[^/]+\/read|watchers(?:\/matches)?)$/,
  },
  POST: {
    no_scheduler: /^\/schedules(?:\/[^/]+\/cancel)?$/,
    no_grants: /^\/grants(?:\/batch|\/[^/]+\/(?:update|revoke))?$/,
    no_schemas: /^\/schemas$/,
    no_files: /^\/attachments(?:\/uploads(?:\/[^/]+)?)?$/,
    no_tasks:
      /^\/tasks(?:\/(?:batch|claim|[^/]+\/(?:claim|renew|release|fail|block|unblock|reopen|assign|needs|cancel)))?$/,
    no_managed_sync: /^\/syncs(?:\/[^/]+\/remove)?$/,
    not_implemented:
      /^\/(?:channels|messages(?:\/[^/]+\/(?:reactions|labels|typing))?|inbox\/[^/]+(?:\/[^/]+\/ack)?|sync\/(?:imports|receipts)|sources\/[^/]+\/join|webhooks\/[^/]+|watchers(?:\/matches\/[^/]+\/ack)?)$/,
  },
};
const localDiscovery = {
  version: "0.64.0",
  team_id: null,
  project_id: null,
  sync: [],
};
export class BoardRefusal extends Error {
  readonly response: BoardHttpResponse;
  constructor(response: BoardHttpResponse) {
    super("Board request refused.");
    this.response = response;
  }
}

export const unauthorized: BoardHttpResponse = {
  status: 401,
  body: { error: { code: "unauthorized", message: "Token required." } },
};
const notFound = boardError(404, "not_found", "Unknown route.");

export function boardRoutes(
  authenticate: BoardAuthenticator,
  publicUrl?: string,
  routes: readonly BoardRoute[] = [],
): Parameters<BoardHttpListener>[1] {
  return async ({ method, path, target, origin, headers, body, signal }) => {
    if (method === "GET" && path === "/") {
      const url = publicUrl ?? origin;
      return { status: 200, body: { ...localDiscovery, url, audience: url } };
    }
    let authenticated: BoardCaller | undefined;
    try {
      authenticated = await authenticate(headers);
    } catch (error) {
      if (error instanceof BoardRefusal) return error.response;
      throw error;
    }
    signal.throwIfAborted();
    if (!authenticated) return unauthorized;
    if (headers.get("x-board-scope") !== null)
      return boardError(400, "invalid_scope", "x-board-scope is retired.");
    const scope = headers.get("x-board-can");
    let caller = authenticated;
    if (scope !== null)
      try {
        caller = scopeCaller(authenticated, scope);
      } catch (error) {
        if (error instanceof ScopeInvalid)
          return boardError(400, "invalid_scope", error.message);
        throw error;
      }
    if (method === "GET" && path === "/me")
      return { status: 200, body: caller.me };
    if (method === "POST" && /^\/tasks\/[^/]+\/complete$/.test(path))
      return authorityRequired;
    const query = new URLSearchParams(target.slice(path.length + 1));
    if (
      method === "GET" &&
      path === "/threads" &&
      (query.has("text") ||
        query.has("q") ||
        query.get("channel")?.endsWith("/"))
    )
      return boardError(501, "not_supported", "Search is unavailable.");
    const route = routes.find(
      (entry) => entry.method === method && entry.path.test(path),
    );
    if (route) return route.handle({ path, query, body, signal }, caller);
    if (method !== "GET" && method !== "POST") return notFound;
    const pending = Object.entries(pendingRoutes[method]).find(([, pattern]) =>
      pattern.test(path),
    );
    return pending ? boardError(501, pending[0], "Deferred route.") : notFound;
  };
}
