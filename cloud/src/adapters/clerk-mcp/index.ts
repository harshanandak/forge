import { createClerkClient } from "@clerk/backend";
import {
  clerkMcpConfig,
  type ClerkMcpEnv,
  type ClerkMcpPort,
  type ClerkMcpVerification,
} from "../../clerk-mcp.ts";

export type ClerkAuthenticate = (
  request: Request,
  options: {
    readonly acceptsToken: "oauth_token";
    readonly audience: string;
  },
) => Promise<{
  readonly isAuthenticated: boolean;
  readonly reason?: string | null;
}>;

const UNAVAILABLE_REASONS = new Set([
  "token-verification-failed",
  "jwk-local-missing",
  "jwk-remote-failed-to-load",
  "jwk-remote-invalid",
  "jwk-remote-missing",
  "jwk-failed-to-resolve",
  "secret-key-invalid",
  "unexpected-error",
]);

const unavailable: ClerkMcpVerification = { kind: "unavailable" };
const invalidToken: ClerkMcpVerification = { kind: "invalid_token" };

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error))
    return undefined;
  const status = (error as { status: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

export function createClerkMcpPort(
  publishableKey: string,
  secretKey: string,
  authenticate?: ClerkAuthenticate,
): ClerkMcpPort {
  const client =
    authenticate === undefined
      ? createClerkClient({ publishableKey, secretKey })
      : undefined;
  const run: ClerkAuthenticate =
    authenticate ??
    (async (request, options) => {
      if (client === undefined) throw new Error("Clerk client unavailable");
      return client.authenticateRequest(request, options);
    });
  return {
    async verify(request, resourceUrl) {
      try {
        const state = await run(request, {
          acceptsToken: "oauth_token",
          audience: resourceUrl,
        });
        if (state.isAuthenticated) return { kind: "verified" };
        return UNAVAILABLE_REASONS.has(state.reason ?? "")
          ? unavailable
          : invalidToken;
      } catch (error) {
        const status = statusOf(error);
        return status !== undefined &&
          status >= 400 &&
          status < 500 &&
          status !== 429
          ? invalidToken
          : unavailable;
      }
    },
  };
}

export function createClerkMcpPortFromEnv(
  env: ClerkMcpEnv,
): ClerkMcpPort | undefined {
  const config = clerkMcpConfig(env);
  return config === undefined
    ? undefined
    : createClerkMcpPort(config.publishableKey, config.secretKey);
}
