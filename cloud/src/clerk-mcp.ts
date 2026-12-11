import type { AgentIdentity } from "../../src/ports/agent-identity.ts";
import { writeAgentAudit } from "./agent-audit.ts";
import { directoryClient } from "./auth/directory.ts";
import {
  FEEDBACK_TOOL,
  feedbackResponse,
  submitFeedback,
} from "./mcp-feedback.ts";
import { mcpCommandBody } from "./mcp-read.ts";
import { mcpRpc, type McpRun, type McpToolPolicy } from "./mcp-rpc.ts";
import { PROJECT_NAME } from "./project-name.ts";
import { approverOf } from "./tokens.ts";
import { admittedProjects, isAdmitted } from "./v3-selector.ts";

export type ClerkMcpEnv = Readonly<Record<string, unknown>>;

export type ClerkMcpVerification =
  | {
      readonly kind: "verified";
      readonly subject: string;
      readonly agent?: AgentIdentity;
    }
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
const serverError = (): Response => json({ error: "server_error" }, 500);
const OWNER_TTL_MS = 60_000;
export const AGENT_MCP_TOOLS: ReadonlySet<string> = new Set([
  "issue_list",
  "issue_show",
  "issue_create",
  "issue_comment",
  "issue_claim",
  "issue_release",
  "submit_feedback",
]);

interface Projects {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

function projectsOf(env: ClerkMcpEnv): Projects | undefined {
  const projects = env.PROJECTS as Partial<Projects> | null | undefined;
  return typeof projects?.idFromName === "function" &&
    typeof projects.get === "function"
    ? (projects as Projects)
    : undefined;
}

type Standing = "member" | "forbidden" | "unavailable";

async function standing(
  env: ClerkMcpEnv,
  config: ClerkMcpConfig,
  project: string,
  subject: string,
): Promise<Standing> {
  const issuer = env.CLERK_ISSUER;
  if (typeof issuer !== "string" || issuer !== config.frontendApiUrl)
    return "unavailable";
  const owner = env.FORGE_OWNER_SUBJECT;
  if (typeof owner === "string" && owner !== "" && subject === owner)
    return "member";
  const directory = directoryClient(env);
  if (directory === undefined) return "forbidden";
  try {
    return (await directory.isMember(project, issuer, subject))
      ? "member"
      : "forbidden";
  } catch {
    return "unavailable";
  }
}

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
  const drop = (): void => void request.body?.cancel().catch(() => undefined);
  if (metadata !== null || request.method !== "POST") drop();
  const project = match[1]!;
  if (!isAdmitted(env, project)) {
    drop();
    return notFound();
  }
  const config = clerkMcpConfig(env);
  if (config === undefined) {
    drop();
    return notFound();
  }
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
  const challenge = (error?: string): Response => {
    drop();
    return json(
      error === undefined ? { error: "unauthorized" } : { error },
      401,
      {
        "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}"${
          error === undefined ? "" : `, error="${error}"`
        }`,
      },
    );
  };
  if (!/^Bearer \S+$/i.test(request.headers.get("authorization") ?? ""))
    return challenge();
  if (port === undefined) {
    drop();
    return notFound();
  }
  const result = await port.verify(request, resource);
  if (result.kind === "unavailable") {
    drop();
    return serverError();
  }
  if (result.kind !== "verified") return challenge("invalid_token");
  const access = await standing(env, config, project, result.subject);
  if (access !== "member") {
    drop();
    return access === "forbidden"
      ? json({ error: "forbidden" }, 403)
      : serverError();
  }
  const owner = `oauth-owner:${await approverOf({
    issuer: config.frontendApiUrl,
    subject: result.subject,
  })}`;
  const run: McpRun = (op, input) => {
    if (op === FEEDBACK_TOOL.op)
      return submitFeedback(input, {
        secretKey: config.secretKey,
        labels: [...admittedProjects(env), project, "forge"],
        takeBucket: async () => {
          const projects = projectsOf(env);
          if (projects === undefined)
            throw new Error("Projects binding unavailable");
          const response = await projects
            .get(projects.idFromName(project))
            .fetch(
              new Request(
                `https://project.internal/p/${project}/feedback-bucket`,
                {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    "X-Forge-Owner": owner,
                    "X-Forge-Owner-Expires": String(Date.now() + OWNER_TTL_MS),
                  },
                  body: JSON.stringify({ subject: result.subject }),
                },
              ),
            );
          if (!response.ok) throw new Error("Feedback bucket unavailable");
          const body = (await response.json().catch(() => undefined)) as
            { ok?: boolean; value?: { allowed?: unknown } } | undefined;
          if (body?.ok !== true || typeof body.value?.allowed !== "boolean")
            throw new Error("Feedback bucket unavailable");
          return body.value.allowed;
        },
      }).then(feedbackResponse);
    const projects = projectsOf(env);
    if (projects === undefined)
      return Promise.reject(new Error("Projects binding unavailable"));
    return projects.get(projects.idFromName(project)).fetch(
      new Request(`https://project.internal/p/${project}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forge-Owner": owner,
          "X-Forge-Owner-Expires": String(Date.now() + OWNER_TTL_MS),
        },
        body: mcpCommandBody(op, input, owner),
      }),
    );
  };
  const agent = result.agent;
  const policy: McpToolPolicy | undefined =
    agent === undefined
      ? undefined
      : {
          allows: (name) => AGENT_MCP_TOOLS.has(name),
          called: (name, allowed) =>
            writeAgentAudit("mcp", name, allowed ? "allowed" : "denied", agent),
        };
  return mcpRpc(request, run, policy);
}
