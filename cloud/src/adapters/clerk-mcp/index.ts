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
  readonly toAuth?: () => { readonly subject?: string | null };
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
const NETWORK_FAILURES = ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"] as const;
const NETWORK_FAILURE_CODES: ReadonlySet<string> = new Set(NETWORK_FAILURES);
const MACHINE_ERROR_CODES: ReadonlySet<string> = new Set([
  "token-invalid",
  "secret-key-invalid",
  "unexpected-error",
  "token-verification-failed",
]);
const UNAVAILABLE_MESSAGE_PREFIXES = [
  "Failed to load JWKS",
  "Failed to resolve JWK",
  "Error loading Clerk JWKS",
  "fetch failed",
  ...NETWORK_FAILURES,
] as const;

const unavailable: ClerkMcpVerification = { kind: "unavailable" };
const invalidToken: ClerkMcpVerification = { kind: "invalid_token" };

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error))
    return undefined;
  const status = error.status;
  return typeof status === "number" ? status : undefined;
}

function stringProperty(
  error: unknown,
  property: "code" | "message" | "reason",
): string | undefined {
  if (typeof error !== "object" || error === null || !(property in error))
    return undefined;
  const value = (error as Record<string, unknown>)[property];
  return typeof value === "string" ? value : undefined;
}

function hasUnavailableMessage(message: string | null | undefined): boolean {
  return (
    typeof message === "string" &&
    UNAVAILABLE_MESSAGE_PREFIXES.some((prefix) => message.startsWith(prefix))
  );
}

function isUnavailableFailure(
  reason: string | null | undefined,
  message: string | null | undefined,
): boolean {
  if (reason === "token-verification-failed")
    return hasUnavailableMessage(message);
  if (reason === undefined || reason === null)
    return hasUnavailableMessage(message);
  return UNAVAILABLE_REASONS.has(reason) || NETWORK_FAILURE_CODES.has(reason);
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
        if (state.isAuthenticated) {
          const subject = state.toAuth?.().subject;
          return typeof subject === "string" && subject !== ""
            ? { kind: "verified", subject }
            : invalidToken;
        }
        return isUnavailableFailure(state.reason, state.message)
          ? unavailable
          : invalidToken;
      } catch (error) {
        const message = stringProperty(error, "message");
        const reason = stringProperty(error, "reason");
        if (reason !== undefined)
          return isUnavailableFailure(reason, message)
            ? unavailable
            : invalidToken;
        const code = stringProperty(error, "code");
        if (
          code !== undefined &&
          (NETWORK_FAILURE_CODES.has(code) || MACHINE_ERROR_CODES.has(code))
        )
          return isUnavailableFailure(code, message)
            ? unavailable
            : invalidToken;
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
