import type { ForgeError } from "../../src/generated/types.ts";

export const COMMAND_RATE_WINDOW_MS = 60_000;
export const COMMAND_TOKEN_LIMIT = 120;
export const COMMAND_PROJECT_LIMIT = 600;
export const COMMAND_MAX_TRACKED_TOKENS = 1024;

export interface CommandRateLimitOptions {
  readonly windowMs?: number;
  readonly tokenLimit?: number;
  readonly projectLimit?: number;
  readonly maxTrackedTokens?: number;
}

export type CommandRateDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfter: number };

export interface CommandRateLimiter {
  take(tokenId: string, now: number): CommandRateDecision;
  readonly trackedTokens: number;
}

export function createCommandRateLimiter(
  options: CommandRateLimitOptions = {},
): CommandRateLimiter {
  const windowMs = options.windowMs ?? COMMAND_RATE_WINDOW_MS;
  const tokenLimit = options.tokenLimit ?? COMMAND_TOKEN_LIMIT;
  const projectLimit = options.projectLimit ?? COMMAND_PROJECT_LIMIT;
  const maxTrackedTokens =
    options.maxTrackedTokens ?? COMMAND_MAX_TRACKED_TOKENS;
  let currentWindow = -1;
  let projectCount = 0;
  const tokens = new Map<string, number>();

  return {
    take(tokenId, now) {
      const windowStart = Math.floor(now / windowMs) * windowMs;
      if (windowStart > currentWindow) {
        currentWindow = windowStart;
        projectCount = 0;
        tokens.clear();
      }
      const activeWindow = currentWindow;
      const retryAfter = Math.max(
        1,
        Math.ceil((activeWindow + windowMs - now) / 1000),
      );
      if (projectCount >= projectLimit) return { allowed: false, retryAfter };
      const count = tokens.get(tokenId) ?? 0;
      if (count >= tokenLimit) return { allowed: false, retryAfter };
      if (!tokens.has(tokenId) && tokens.size >= maxTrackedTokens)
        return { allowed: false, retryAfter };
      tokens.set(tokenId, count + 1);
      projectCount += 1;
      return { allowed: true };
    },
    get trackedTokens() {
      return tokens.size;
    },
  };
}

export function commandRateLimitResponse(retryAfter: number): Response {
  const error: ForgeError = {
    code: "RATE_LIMITED",
    message: "Command rate limit exceeded; retry after the window resets",
    retry: "safe",
  };
  return Response.json(
    {
      ok: false,
      status: "FAIL",
      error,
      warnings: [],
    },
    {
      status: 429,
      headers: {
        "Cache-Control": "no-store",
        "Retry-After": String(retryAfter),
      },
    },
  );
}
