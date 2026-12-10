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
  readonly message?: string | null;
}>;

export interface ClerkMcpClientOptions {
  readonly jwtKey?: string;
  readonly authenticate?: ClerkAuthenticate;
}

const UNAVAILABLE_REASONS = new Set([
  "jwk-local-missing",
  "jwk-remote-failed-to-load",
  "jwk-remote-invalid",
  "jwk-remote-missing",
  "jwk-failed-to-resolve",
  "secret-key-invalid",
  "unexpected-error",
]);
const TRANSPORT_MESSAGE =
  /JWK|ECONN|Unable to connect|fetch|timed? ?out|network/i;

const unavailable: ClerkMcpVerification = { kind: "unavailable" };
const invalidToken: ClerkMcpVerification = { kind: "invalid_token" };

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error))
    return undefined;
  const status = error.status;
  return typeof status === "number" ? status : undefined;
}

export function createClerkMcpPort(
  publishableKey: string,
  secretKey: string,
  options: ClerkMcpClientOptions = {},
): ClerkMcpPort {
  const client =
    options.authenticate === undefined
      ? createClerkClient({
          publishableKey,
          secretKey,
          telemetry: { disabled: true },
          ...(options.jwtKey === undefined ? {} : { jwtKey: options.jwtKey }),
        })
      : undefined;
  const run: ClerkAuthenticate =
    options.authenticate ??
    (async (request, authOptions) => {
      if (client === undefined) throw new Error("Clerk client unavailable");
      return client.authenticateRequest(request, authOptions);
    });
  return {
    async verify(request, resourceUrl) {
      try {
        const state = await run(request, {
          acceptsToken: "oauth_token",
          audience: resourceUrl,
        });
        if (state.isAuthenticated) return { kind: "verified" };
        if (state.reason === "token-verification-failed")
          return TRANSPORT_MESSAGE.test(state.message ?? "")
            ? unavailable
            : invalidToken;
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
