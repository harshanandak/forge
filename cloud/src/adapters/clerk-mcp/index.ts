import { createClerkClient } from "@clerk/backend";
import { parseJsonWithUniqueNames } from "../../../../src/contract/json-unique-names.ts";
import { agentClaimOf } from "../../../../src/ports/agent-identity.ts";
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
  readonly token?: string | null;
  readonly toAuth?: () => { readonly subject?: string | null };
}>;

export type ClerkClientFactory = (options: {
  readonly publishableKey: string;
  readonly secretKey: string;
  readonly telemetry: { readonly disabled: true };
  readonly jwtKey?: string;
}) => ClerkClient;

export interface ClerkMcpClientOptions {
  readonly jwtKey?: string;
  readonly authenticate?: ClerkAuthenticate;
  readonly createClient?: ClerkClientFactory;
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

function verifiedJwtPayload(token: unknown): unknown {
  if (typeof token !== "string") return undefined;
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  if (!/^[A-Za-z0-9_-]+$/.test(parts[1]!)) return null;
  try {
    const base64 = parts[1]!.replaceAll("-", "+").replaceAll("_", "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const payload = parseJsonWithUniqueNames(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    return typeof payload === "object" &&
      payload !== null &&
      !Array.isArray(payload)
      ? payload
      : null;
  } catch {
    return null;
  }
}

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

const MAX_CLERK_CLIENTS = 4;
type ClerkClient =
  | ReturnType<typeof createClerkClient>
  | { readonly authenticateRequest: ClerkAuthenticate };
const clerkClients = new Map<string, ClerkClient>();

function cachedClerkClient(
  publishableKey: string,
  secretKey: string,
  jwtKey: string | undefined,
  createClient: ClerkClientFactory,
): ClerkClient {
  const key = JSON.stringify([publishableKey, secretKey, jwtKey ?? ""]);
  const cached = clerkClients.get(key);
  if (cached !== undefined) {
    clerkClients.delete(key);
    clerkClients.set(key, cached);
    return cached;
  }
  const client = createClient({
    publishableKey,
    secretKey,
    telemetry: { disabled: true },
    ...(jwtKey === undefined ? {} : { jwtKey }),
  });
  if (clerkClients.size >= MAX_CLERK_CLIENTS) {
    const oldest = clerkClients.keys().next().value;
    if (oldest !== undefined) clerkClients.delete(oldest);
  }
  clerkClients.set(key, client);
  return client;
}

export function createClerkMcpPort(
  publishableKey: string,
  secretKey: string,
  options: ClerkMcpClientOptions = {},
): ClerkMcpPort {
  const client =
    options.authenticate === undefined
      ? cachedClerkClient(
          publishableKey,
          secretKey,
          options.jwtKey,
          options.createClient ?? createClerkClient,
        )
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
          const auth = state.toAuth?.();
          const subject = auth?.subject;
          if (typeof subject !== "string" || subject === "")
            return invalidToken;
          const payload = verifiedJwtPayload(state.token);
          if (payload === null) return invalidToken;
          const tokenMarker = agentClaimOf(payload);
          if (tokenMarker.kind === "invalid") return invalidToken;
          return {
            kind: "verified",
            subject,
            ...(tokenMarker.kind === "agent"
              ? { agent: tokenMarker.agent }
              : {}),
          };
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
