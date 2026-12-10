import { PROJECT_NAME, isProjectName } from "./project-name.ts";

export type ClerkMcpEnv = Readonly<Record<string, unknown>>;

export type ClerkMcpVerification =
  | { readonly kind: "verified" }
  | { readonly kind: "invalid_token" }
  | { readonly kind: "unavailable" };

export interface ClerkMcpPort {
  verify(request: Request, resourceUrl: string): Promise<ClerkMcpVerification>;
}

export interface ClerkMcpConfig {
  readonly publishableKey: string;
  readonly secretKey: string;
  readonly frontendApiUrl: string;
}

const HOST =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
const ENCODED = /^[A-Za-z0-9+/_-]+={0,2}$/;

function decodedHost(key: string): string | undefined {
  const parts = key.split("_");
  if (
    parts.length !== 3 ||
    parts[0] !== "pk" ||
    (parts[1] !== "test" && parts[1] !== "live")
  )
    return undefined;
  const encoded = parts[2];
  if (encoded === undefined || !ENCODED.test(encoded)) return undefined;
  let decoded: string;
  try {
    const standard = encoded.replaceAll("-", "+").replaceAll("_", "/");
    decoded = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
  } catch {
    return undefined;
  }
  if (!decoded.endsWith("$")) return undefined;
  const host = decoded.slice(0, -1);
  return HOST.test(host) ? host : undefined;
}

export function isClerkPublishableKey(value: unknown): value is string {
  return typeof value === "string" && decodedHost(value) !== undefined;
}

export function clerkFrontendApiUrl(
  publishableKey: string,
): string | undefined {
  const host = decodedHost(publishableKey);
  return host === undefined ? undefined : `https://${host}`;
}

export function clerkMcpConfig(env: ClerkMcpEnv): ClerkMcpConfig | undefined {
  const publishableKey = env.CLERK_PUBLISHABLE_KEY;
  const secretKey = env.CLERK_SECRET_KEY;
  if (!isClerkPublishableKey(publishableKey)) return undefined;
  if (typeof secretKey !== "string" || secretKey === "") return undefined;
  const frontendApiUrl = clerkFrontendApiUrl(publishableKey);
  if (frontendApiUrl === undefined) return undefined;
  return { publishableKey, secretKey, frontendApiUrl };
}

const METADATA_ROUTE = new RegExp(
  `^/\\.well-known/oauth-protected-resource/p/(${PROJECT_NAME})/mcp$`,
);
const MCP_ROUTE = new RegExp(`^/p/(${PROJECT_NAME})/mcp$`);

export function isClerkMcpRoute(request: Request): boolean {
  const path = new URL(request.url).pathname;
  return METADATA_ROUTE.test(path) || MCP_ROUTE.test(path);
}

const json = (
  body: unknown,
  status: number,
  headers: Readonly<Record<string, string>> = {},
): Response => Response.json(body, { status, headers });

const notFound = (): Response => json({ error: "not_found" }, 404);

export async function clerkMcpRoute(
  request: Request,
  env: ClerkMcpEnv,
  port?: ClerkMcpPort,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const metadata = METADATA_ROUTE.exec(url.pathname);
  const mcp = MCP_ROUTE.exec(url.pathname);
  const match = metadata ?? mcp;
  if (match === null) return undefined;
  void request.body?.cancel().catch(() => undefined);
  const project = match[1]!;
  if (!isProjectName(project) || project !== env.FORGE_CLOUD_PROJECT)
    return notFound();
  const config = clerkMcpConfig(env);
  if (config === undefined) return notFound();
  const resource = `${url.origin}/p/${project}/mcp`;
  if (metadata !== null) {
    if (request.method !== "GET" && request.method !== "OPTIONS")
      return json({ error: "method_not_allowed" }, 405, {
        Allow: "GET, OPTIONS",
      });
    return json(
      {
        resource,
        authorization_servers: [config.frontendApiUrl],
        bearer_methods_supported: ["header"],
      },
      200,
      {
        "Cache-Control": "max-age=3600",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
      },
    );
  }
  if (request.method !== "POST")
    return json({ error: "method_not_allowed" }, 405, { Allow: "POST" });
  const metadataUrl = `${url.origin}/.well-known/oauth-protected-resource/p/${project}/mcp`;
  const challenge = (error?: string): Response =>
    json(error === undefined ? { error: "unauthorized" } : { error }, 401, {
      "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}"${
        error === undefined ? "" : `, error="${error}"`
      }`,
    });
  if (!/^Bearer \S+$/i.test(request.headers.get("authorization") ?? ""))
    return challenge();
  if (port === undefined) return notFound();
  const result = await port.verify(request, resource);
  if (result.kind === "verified")
    return json({ error: "not_implemented" }, 501);
  if (result.kind === "unavailable")
    return json({ error: "server_error" }, 500);
  return challenge("invalid_token");
}
