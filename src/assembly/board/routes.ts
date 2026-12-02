import { createHash, timingSafeEqual } from "node:crypto";
import type {
  BoardHttpRequest,
  BoardHttpResponse,
} from "../../ports/board-http.ts";
import {
  authorityRequired,
  notFound,
  deferred,
  unauthorized,
} from "./errors.ts";

const reads = [
  /^\/(?:channels|actors|messages|threads|links|events|schedules|tasks|grants|schemas|watchers|openapi\.json)$/,
  /^\/(?:messages|posts|schemas|attachments|avatars|inbox)\/[^/]+$/,
  /^\/(?:messages\/[^/]+\/sync|tasks\/batch\/[^/]+|grants\/explain|watchers\/matches)$/,
  /^\/(?:inbox\/[^/]+\/next|sync\/(?:threads\/[^/]+|find|copies)|sources\/[^/]+\/read)$/,
];

const writes = [
  /^\/(?:channels|messages|schedules|tasks|grants|schemas|attachments|watchers|wake)$/,
  /^\/messages\/[^/]+\/(?:edit|delete|reactions|labels|sync|typing)$/,
  /^\/tasks\/(?:batch|claim|[^/]+\/(?:claim|renew|release|fail|block|unblock|reopen|assign|needs|cancel))$/,
  /^\/(?:schedules\/[^/]+\/cancel|grants\/(?:batch|[^/]+\/(?:update|revoke)))$/,
  /^\/(?:attachments\/uploads(?:\/[^/]+)?|inbox\/[^/]+(?:\/[^/]+\/ack)?)$/,
  /^\/(?:sync\/(?:imports|receipts)|sources\/[^/]+\/join|webhooks\/[^/]+|watchers\/matches\/[^/]+\/ack)$/,
];

const identity = {
  actor: "board:forge",
  principal: "board:forge",
  kind: "deployment",
  handle: "forge",
  name: "Forge",
  avatar: null,
  profile: null,
  expiresAt: null,
  can: {},
};

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

export function boardRoutes(token: string) {
  const expected = digest(token);
  return (request: BoardHttpRequest): BoardHttpResponse => {
    const { method, path, authorization, origin } = request;
    if (method === "GET" && path === "/")
      return {
        status: 200,
        body: {
          version: "1",
          url: origin,
          audience: origin,
          team_id: null,
          project_id: null,
          sync: [],
        },
      };
    const bearer = authorization?.match(
      /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i,
    )?.[1];
    if (bearer === undefined || !timingSafeEqual(digest(bearer), expected))
      return unauthorized;
    if (method === "GET" && path === "/me")
      return { status: 200, body: identity };
    if (method === "POST" && /^\/tasks\/[^/]+\/complete$/.test(path))
      return authorityRequired;
    const routes = method === "GET" ? reads : method === "POST" ? writes : [];
    return routes.some((route) => route.test(path)) ? deferred : notFound;
  };
}
