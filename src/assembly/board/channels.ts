import { ForgeFailure } from "../../contract/failure.ts";
import {
  DEFAULT_PARSE_LIMITS,
  parseUntrustedJson,
} from "../../contract/untrusted.ts";
import { record } from "../../surface/dispatch.ts";
import { boardError } from "./errors.ts";
import type { BoardRoute } from "./routes.ts";
import {
  createChannel,
  isChannelPath,
  listChannels,
  type BoardStore,
} from "./store.ts";

const channelPath = /^\/channels$/;
const parseLimits = {
  ...DEFAULT_PARSE_LIMITS,
  maxDepth: 32,
  maxStringLength: 10_000,
};
const invalid = boardError(400, "invalid_request", "Invalid channel request.");
const forbidden = boardError(403, "forbidden", "Channel access is required.");
const unavailable = boardError(503, "unavailable", "Board store unavailable.");
const conflict = boardError(409, "conflict", "Board state changed.");
const queryKeys = new Set(["prefix", "after", "limit"]);

export function storeFailure(error: unknown): ReturnType<typeof boardError> {
  if (error instanceof ForgeFailure) {
    if (error.error.code === "REVISION_CONFLICT") return conflict;
    if (error.error.code === "UNAVAILABLE") return unavailable;
  }
  throw error;
}

function channelQuery(query: URLSearchParams) {
  const prefix = query.get("prefix");
  const after = query.get("after");
  const limit = Number(query.get("limit") ?? 100);
  const keys = [...query.keys()];
  if (
    new Set(keys).size !== keys.length ||
    keys.some((key) => !queryKeys.has(key)) ||
    (prefix !== null && (prefix.length < 1 || prefix.length > 501)) ||
    (after !== null &&
      (!after.length || (after.length > 1024 && !isChannelPath(after)))) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 500
  )
    return;
  return { prefix: prefix ?? "", after: after ?? "", limit };
}

export function channelRoutes(store: BoardStore): readonly BoardRoute[] {
  return [
    {
      method: "GET",
      path: channelPath,
      handle({ query, signal }, caller) {
        const options = channelQuery(query);
        if (!options) return invalid;
        return store(false, caller.actor, signal, (owner) => ({
          status: 200,
          body: listChannels(owner, options, (path) =>
            caller.allows("read", path),
          ),
        })).catch(storeFailure);
      },
    },
    {
      method: "POST",
      path: channelPath,
      handle({ body, signal }, caller) {
        const parsed = parseUntrustedJson(body, parseLimits);
        const value = parsed.ok ? record(parsed.value) : undefined;
        if (
          !value ||
          Object.keys(value).length !== 1 ||
          !isChannelPath(value.path)
        )
          return invalid;
        const path = value.path;
        if (!caller.allows("read", path) || !caller.allows("post", path))
          return forbidden;
        return store(true, caller.actor, signal, (owner) => {
          if (!owner) return unavailable;
          const created = createChannel(owner, path);
          return {
            status: created ? 201 : 200,
            body: { channel: { path }, created },
          };
        }).catch(storeFailure);
      },
    },
  ];
}
