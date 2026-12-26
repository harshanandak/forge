import { refusal as bindingRefusal } from "./binding-mcp.ts";
import type { AgentIdentity } from "../../src/ports/agent-identity.ts";
import { writeAgentAudit } from "./agent-audit.ts";
import {
  directoryClient,
  roleAllows,
  type MemberRole,
} from "./auth/directory.ts";
import {
  FEEDBACK_TOOL,
  feedbackResponse,
  submitFeedback,
} from "./mcp-feedback.ts";
import {
  LIST_PROJECTS_TOOL,
  MCP_TOOLS,
  mcpCommandBody,
  PROJECT_PREFLIGHT_TOOL,
  withProjectParameter,
  type McpTool,
} from "./mcp-read.ts";
import {
  BLOCK_TOOLS,
  customBlockTools,
  type CustomBlockTarget,
} from "./mcp-blocks.ts";
import {
  CATALOG_TOOL_NAMES,
  compactProfileTools,
  parseToolListProfile,
  withCatalogProfile,
} from "./mcp-catalog.ts";
import {
  explainIntentConflict,
  resolveIntent,
  resolveSnapshotRev,
} from "./mcp-idempotency.ts";
import { PINNED_ALL_MCP_TOOLS, PINNED_MCP_TOOLS } from "./mcp-pinned-tools.ts";
import {
  ifNoneMatchMatches,
  notModifiedResponse,
  weakEtag,
} from "./mcp-etag.ts";
import { MEMORY_TOOLS } from "./mcp-memory.ts";
import { compareVersions, type BlockValue } from "./v3-block.ts";
import {
  PROMPT_METHODS,
  SKILL_RESOURCE_METHODS,
  mcpErrorText,
  mcpRpc,
  parseBoundedMcpBody,
  type McpRun,
  type McpToolPolicy,
  type PreParsedMcpBody,
} from "./mcp-rpc.ts";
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
  readonly origin: string;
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

function canonicalOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "" || /[\s\\]/.test(value))
    return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    return undefined;
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    return undefined;
  if (parsed.pathname !== "/callback") return undefined;
  if (value !== `${parsed.origin}/callback`) return undefined;
  return parsed.origin;
}

export function clerkMcpConfig(env: ClerkMcpEnv): ClerkMcpConfig | undefined {
  const publishableKey = env.CLERK_PUBLISHABLE_KEY;
  const secretKey = env.CLERK_SECRET_KEY;
  if (!isClerkPublishableKey(publishableKey)) return undefined;
  if (typeof secretKey !== "string" || secretKey === "") return undefined;
  const frontendApiUrl = clerkFrontendApiUrl(publishableKey);
  if (frontendApiUrl === undefined) return undefined;
  const origin = canonicalOrigin(env.CLERK_REDIRECT_URI);
  if (origin === undefined) return undefined;
  return { publishableKey, secretKey, frontendApiUrl, origin };
}

const METADATA_ROUTE = new RegExp(
  `^/\\.well-known/oauth-protected-resource/p/(${PROJECT_NAME})/mcp$`,
);
const MCP_ROUTE = new RegExp(`^/p/(${PROJECT_NAME})/mcp$`);
const UNIFIED_METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";
const UNIFIED_PATH = "/mcp";

export function isClerkMcpRoute(request: Request): boolean {
  const path = new URL(request.url).pathname;
  return (
    path === UNIFIED_METADATA_PATH ||
    path === UNIFIED_PATH ||
    METADATA_ROUTE.test(path) ||
    MCP_ROUTE.test(path)
  );
}

const PINNED_TOOLS: readonly McpTool[] = PINNED_MCP_TOOLS;
const PINNED_ALL_TOOLS: readonly McpTool[] = PINNED_ALL_MCP_TOOLS;
const PINNED_READONLY_TOOLS: readonly McpTool[] = PINNED_ALL_TOOLS.filter(
  (tool) => tool.annotations.readOnlyHint,
);
const PINNED_WRITE_NAMES: ReadonlySet<string> = new Set(
  PINNED_ALL_TOOLS.filter((tool) => !tool.annotations.readOnlyHint).map(
    (tool) => tool.name,
  ),
);
const STATIC_TOOL_NAMES: ReadonlySet<string> = new Set(
  [
    ...MCP_TOOLS,
    ...MEMORY_TOOLS,
    ...BLOCK_TOOLS,
    PROJECT_PREFLIGHT_TOOL,
    FEEDBACK_TOOL,
  ].map((tool) => tool.name),
);

const UNIFIED_TOOLS: readonly McpTool[] = [
  LIST_PROJECTS_TOOL,
  ...PINNED_TOOLS.map(withProjectParameter),
  withProjectParameter(FEEDBACK_TOOL),
];
const UNIFIED_READONLY_TOOLS: readonly McpTool[] = UNIFIED_TOOLS.filter(
  (tool) => tool.annotations.readOnlyHint,
);
const UNIFIED_WRITE_NAMES: ReadonlySet<string> = new Set(
  UNIFIED_TOOLS.filter((tool) => !tool.annotations.readOnlyHint).map(
    (tool) => tool.name,
  ),
);

export function hostedMcpTools(
  surface: "unified" | "pinned",
  customTools: readonly McpTool[] = [],
): readonly McpTool[] {
  if (surface === "unified") return UNIFIED_TOOLS;
  return customTools.length === 0
    ? PINNED_ALL_TOOLS
    : [...PINNED_ALL_TOOLS, ...customTools];
}

const UNIFIED_COMPACT_TOOLS = compactProfileTools(UNIFIED_TOOLS);
const PINNED_COMPACT_TOOLS = compactProfileTools(PINNED_ALL_TOOLS);

const json = (
  body: unknown,
  status: number,
  headers: Readonly<Record<string, string>> = {},
): Response => Response.json(body, { status, headers });

const notFound = (): Response => json({ error: "not_found" }, 404);
const serverError = (): Response => json({ error: "server_error" }, 500);
const OWNER_TTL_MS = 60_000;
export const AGENT_MCP_TOOLS: ReadonlySet<string> = new Set([
  "list_projects",
  "issue_list",
  "issue_show",
  "issue_orient",
  "issue_create",
  "issue_comment",
  "issue_claim",
  "orient_and_claim",
  "issue_release",
  "issue_close",
  "issue_update",
  "memory_add",
  "memory_propose-forget",
  "memory_search",
  "memory_list",
  "memory_show",
  "decision_propose",
  "decision_list",
  "decision_show",
  "block_register",
  "block_list",
  "block_show",
  "head_write",
  "project_preflight",
  "submit_feedback",
  "catalog_search",
  "catalog_describe",
  "catalog_call",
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

type Standing = MemberRole | "forbidden" | "unavailable";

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
    return "owner";
  const directory = directoryClient(env);
  if (directory === undefined) return "forbidden";
  try {
    if (directory.memberRole === undefined)
      return (await directory.isMember(project, issuer, subject))
        ? "member"
        : "forbidden";
    return (
      (await directory.memberRole(project, issuer, subject)) ?? "forbidden"
    );
  } catch {
    return "unavailable";
  }
}

const toolError = (status: number, code: string, message: string): Response =>
  Response.json(
    { ok: false, error: { code, message, retry: "never" } },
    { status },
  );

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function withoutProject(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const rest = { ...input };
  delete rest.project;
  return rest;
}

async function authorizedProjects(
  env: ClerkMcpEnv,
  config: ClerkMcpConfig,
  subject: string,
  admitted = admittedProjects(env),
): Promise<ReadonlyMap<string, MemberRole> | "unavailable"> {
  const issuer = env.CLERK_ISSUER;
  if (typeof issuer !== "string" || issuer !== config.frontendApiUrl)
    return "unavailable";
  const owner = env.FORGE_OWNER_SUBJECT;
  if (typeof owner === "string" && owner !== "" && subject === owner)
    return new Map(admitted.map((project) => [project, "owner" as const]));
  const directory = directoryClient(env);
  if (directory === undefined) return new Map();
  try {
    if (directory.memberRoles !== undefined) {
      const roles = await directory.memberRoles(admitted, issuer, subject);
      const authorized = new Map<string, MemberRole>();
      for (const project of admitted) {
        const role = roles.get(project);
        if (role !== undefined) authorized.set(project, role);
      }
      return authorized;
    }
    const entries = await Promise.all(
      admitted.map(
        async (project) =>
          [project, await standing(env, config, project, subject)] as const,
      ),
    );
    const authorized = new Map<string, MemberRole>();
    for (const [project, access] of entries) {
      if (access === "unavailable") return "unavailable";
      if (access !== "forbidden") authorized.set(project, access);
    }
    return authorized;
  } catch {
    return "unavailable";
  }
}

type ProjectResolution =
  | { readonly project: string; readonly role: MemberRole }
  | { readonly error: Response };

function resolveProject(
  input: Record<string, unknown>,
  admitted: readonly string[],
  authorized: ReadonlyMap<string, MemberRole>,
): ProjectResolution {
  const fail = (_status: number, code: string, message: string) => ({
    error: toolError(200, code, message),
  });
  const raw = input.project;
  if (raw !== undefined) {
    if (typeof raw !== "string" || raw === "")
      return fail(
        400,
        "INPUT_INVALID",
        "project must be a non-empty string naming an authorized project",
      );
    if (!admitted.includes(raw))
      return fail(404, "PROJECT_NOT_FOUND", `Project ${raw} is not admitted`);
    const role = authorized.get(raw);
    if (role === undefined)
      return fail(403, "PROJECT_FORBIDDEN", `Project ${raw} is not authorized`);
    return { project: raw, role };
  }
  if (authorized.size === 1) {
    const [project, role] = [...authorized][0]!;
    return { project, role };
  }
  if (authorized.size === 0)
    return fail(403, "FORBIDDEN", "No authorized projects for this caller");
  return fail(
    404,
    "PROJECT_REQUIRED",
    `project is required; authorized projects are ${[...authorized.keys()].join(", ")}`,
  );
}

const readOnlyTools = (tools: readonly McpTool[]): readonly McpTool[] =>
  tools === UNIFIED_TOOLS
    ? UNIFIED_READONLY_TOOLS
    : tools === PINNED_ALL_TOOLS
      ? PINNED_READONLY_TOOLS
      : tools.filter((tool) => tool.annotations.readOnlyHint);

const visibleTools = (
  tools: readonly McpTool[],
  roles: readonly MemberRole[],
): readonly McpTool[] =>
  roles.some((role) => roleAllows(role, "write"))
    ? tools
    : readOnlyTools(tools);

const writeTool = (
  tools: readonly McpTool[],
  name: string | undefined,
): boolean => {
  if (name === undefined) return false;
  if (tools === UNIFIED_TOOLS) return UNIFIED_WRITE_NAMES.has(name);
  if (tools === PINNED_ALL_TOOLS) return PINNED_WRITE_NAMES.has(name);
  const tool = tools.find((entry) => entry.name === name);
  return tool !== undefined && !tool.annotations.readOnlyHint;
};

const viewerWriteRefusal = (): Response =>
  toolError(200, "AUTH_FORBIDDEN", "Viewer role is read-only");

export async function clerkMcpRoute(
  request: Request,
  env: ClerkMcpEnv,
  port?: ClerkMcpPort,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const metadata = METADATA_ROUTE.exec(url.pathname);
  const mcp = MCP_ROUTE.exec(url.pathname);
  const unifiedMetadata = url.pathname === UNIFIED_METADATA_PATH;
  const unified = url.pathname === UNIFIED_PATH;
  const isUnified = unified || unifiedMetadata;
  const match = metadata ?? mcp;
  if (match === null && !isUnified) return undefined;
  const drop = (): void => void request.body?.cancel().catch(() => undefined);
  if (metadata !== null || unifiedMetadata || request.method !== "POST") drop();
  const project = match?.[1];
  const admitted = isUnified
    ? admittedProjects(env).length > 0
    : isAdmitted(env, project);
  if (!admitted) {
    drop();
    return notFound();
  }
  const config = clerkMcpConfig(env);
  if (config === undefined) {
    drop();
    return notFound();
  }
  if (url.origin !== config.origin) {
    drop();
    return notFound();
  }
  const resource = isUnified
    ? `${config.origin}${UNIFIED_PATH}`
    : `${config.origin}/p/${project}/mcp`;
  if (metadata !== null || unifiedMetadata) {
    if (request.method !== "GET" && request.method !== "OPTIONS")
      return json({ error: "method_not_allowed" }, 405, {
        Allow: "GET, OPTIONS",
      });
    const body = {
      resource,
      authorization_servers: [config.frontendApiUrl],
      bearer_methods_supported: ["header"],
    };
    const etag = weakEtag(body);
    const headers = {
      "Cache-Control": "max-age=3600",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      ETag: etag,
    };
    if (
      request.method === "GET" &&
      ifNoneMatchMatches(request.headers.get("if-none-match"), etag)
    )
      return notModifiedResponse(etag, headers);
    return json(body, 200, headers);
  }
  if (request.method !== "POST")
    return json({ error: "method_not_allowed" }, 405, { Allow: "POST" });
  const profile = parseToolListProfile(url);
  if (profile === undefined) {
    drop();
    return json({ error: "invalid_profile" }, 400);
  }
  const metadataUrl = isUnified
    ? `${config.origin}${UNIFIED_METADATA_PATH}`
    : `${config.origin}/.well-known/oauth-protected-resource/p/${project}/mcp`;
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
  const owner = `oauth-owner:${await approverOf({
    issuer: config.frontendApiUrl,
    subject: result.subject,
  })}`;
  const rpcHeaders: Record<string, string> = {};
  let visible: string[] | undefined;
  if (env.FORGE_BINDING_PROJECTS !== undefined) {
    if (typeof env.FORGE_BINDING_PROJECTS !== "string") return bindingRefusal();
    const enabled = env.FORGE_BINDING_PROJECTS.split(",").map((name) =>
      name.trim(),
    );
    const admittedNames = admittedProjects(env);
    const target =
      project ??
      request.headers.get("X-Forge-Project") ??
      (admittedNames.length === 1 ? admittedNames[0] : undefined);
    if (target && enabled.includes(target)) {
      const projects = projectsOf(env);
      const token = request.headers.get("X-Forge-Device");
      const proof = request.headers.get("X-Forge-Binding");
      if (!projects || !admittedNames.includes(target) || !token || !proof)
        return bindingRefusal();
      try {
        const grant = await projects.get(projects.idFromName(target)).fetch(
          new Request(`https://project.internal/p/${target}/bindingrpc`, {
            method: "POST",
            headers: {
              "X-Forge-Owner": owner,
              Authorization: "Bearer " + token,
              "X-Forge-Binding": proof,
            },
          }),
        );
        if (!grant.ok) return bindingRefusal();
        const { id } = (await grant.json()) as { id: unknown };
        if (typeof id !== "string") return bindingRefusal();
        rpcHeaders["X-Forge-Rpc"] = id;
      } catch {
        return bindingRefusal();
      }
    }
    if (isUnified) {
      visible = admittedNames.filter(
        (name) => !enabled.includes(name) || name === target,
      );
      if (!visible.length) return bindingRefusal();
    }
  }
  let authorized: ReadonlyMap<string, MemberRole> | undefined;
  let pinnedRole: MemberRole | undefined;
  if (isUnified) {
    const found = await authorizedProjects(
      env,
      config,
      result.subject,
      visible,
    );
    if (found === "unavailable") {
      drop();
      return serverError();
    }
    if (found.size === 0) {
      drop();
      return json({ error: "forbidden" }, 403);
    }
    authorized = found;
  } else {
    const access = await standing(env, config, project!, result.subject);
    if (access === "forbidden" || access === "unavailable") {
      drop();
      return access === "forbidden"
        ? json({ error: "forbidden" }, 403)
        : serverError();
    }
    pinnedRole = access;
  }
  const submit = async (
    targetProject: string,
    input: unknown,
  ): Promise<Response> => {
    let rateLimited: Response | undefined;
    const outcome = await submitFeedback(input, {
      secretKey: config.secretKey,
      labels: [...admittedProjects(env), targetProject, "forge"],
      takeBucket: async () => {
        const projects = projectsOf(env);
        if (projects === undefined)
          throw new Error("Projects binding unavailable");
        const response = await projects
          .get(projects.idFromName(targetProject))
          .fetch(
            new Request(
              `https://project.internal/p/${targetProject}/feedback-bucket`,
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  ...rpcHeaders,
                  "X-Forge-Owner": owner,
                  "X-Forge-Owner-Expires": String(Date.now() + OWNER_TTL_MS),
                },
                body: JSON.stringify({ subject: result.subject }),
              },
            ),
          );
        if (response.status === 429) {
          rateLimited = response;
          return false;
        }
        if (!response.ok) throw new Error("Feedback bucket unavailable");
        const body = (await response.json().catch(() => undefined)) as
          { ok?: boolean; value?: { allowed?: unknown } } | undefined;
        if (body?.ok !== true || typeof body.value?.allowed !== "boolean")
          throw new Error("Feedback bucket unavailable");
        return body.value.allowed;
      },
    });
    if (rateLimited !== undefined) return rateLimited;
    return feedbackResponse(outcome);
  };
  const forward = (
    targetProject: string,
    op: string,
    input: unknown,
    requestId?: string,
    snapshotRev?: string,
  ): Promise<Response> => {
    const projects = projectsOf(env);
    if (projects === undefined)
      return Promise.reject(new Error("Projects binding unavailable"));
    return projects.get(projects.idFromName(targetProject)).fetch(
      new Request(`https://project.internal/p/${targetProject}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...rpcHeaders,
          "X-Forge-Owner": owner,
          "X-Forge-Owner-Expires": String(Date.now() + OWNER_TTL_MS),
        },
        body: mcpCommandBody(op, input, owner, requestId, snapshotRev),
      }),
    );
  };
  const forwardIntent = async (
    targetProject: string,
    op: string,
    input: Record<string, unknown>,
  ): Promise<Response> => {
    const snapshot = resolveSnapshotRev(op, input);
    if (snapshot.kind === "invalid")
      return toolError(400, "INPUT_INVALID", snapshot.message);
    const snapshotRev =
      snapshot.kind === "valid" ? snapshot.snapshotRev : undefined;
    const intent = await resolveIntent(targetProject, op, snapshot.input);
    if (intent.kind === "invalid")
      return toolError(400, "INPUT_INVALID", intent.message);
    if (intent.kind === "none")
      return forward(targetProject, op, snapshot.input, undefined, snapshotRev);
    return explainIntentConflict(
      await forward(
        targetProject,
        op,
        intent.input,
        intent.requestId,
        snapshotRev,
      ),
    );
  };
  const agent = result.agent;
  let customTools: readonly McpTool[] = [];
  let customTargets: ReadonlyMap<string, CustomBlockTarget> = new Map();
  let parsedBody: PreParsedMcpBody | undefined;
  let refusal: string | undefined;
  if (!isUnified) {
    {
      parsedBody = await parseBoundedMcpBody(request);
      let peeked: { method?: string; name?: string; op?: unknown } = {};
      if (parsedBody.kind === "ok" && isObject(parsedBody.message)) {
        const parsed = parsedBody.message;
        peeked = {
          ...(typeof parsed.method === "string"
            ? { method: parsed.method }
            : {}),
          ...(isObject(parsed.params) && typeof parsed.params.name === "string"
            ? { name: parsed.params.name }
            : {}),
          ...(isObject(parsed.params) && isObject(parsed.params.arguments)
            ? { op: parsed.params.arguments.op }
            : {}),
        };
      }
      const staticNames = STATIC_TOOL_NAMES;
      const shouldFetchBlocks =
        profile === "compact"
          ? peeked.method === "tools/call" &&
            peeked.name !== undefined &&
            CATALOG_TOOL_NAMES.has(peeked.name) &&
            !PINNED_ALL_TOOLS.some(
              (tool) => tool.name === peeked.op || tool.op === peeked.op,
            )
          : peeked.method === "tools/list" ||
            (peeked.method !== undefined &&
              (SKILL_RESOURCE_METHODS.has(peeked.method) ||
                PROMPT_METHODS.has(peeked.method))) ||
            (peeked.method === "tools/call" &&
              peeked.name !== undefined &&
              !staticNames.has(peeked.name));
      if (shouldFetchBlocks) {
        try {
          const blocks: (BlockValue & { readonly latest?: boolean })[] = [];
          let complete = false;
          let after: string | undefined;
          for (let page = 0; page < 50; page++) {
            const registry = await forward(project!, "cloud.block-list", {
              ...(after === undefined ? {} : { after }),
              limit: 100,
            });
            const envelope = (await registry.json().catch(() => undefined)) as
              | {
                  ok?: boolean;
                  result?: {
                    blocks?: unknown;
                    truncated?: unknown;
                    next?: unknown;
                  };
                  error?: { code?: unknown; message?: unknown };
                }
              | undefined;
            if (registry.status === 429) {
              refusal = mcpErrorText(envelope?.error);
              break;
            }
            if (
              envelope?.ok !== true ||
              !isObject(envelope.result) ||
              !Array.isArray(envelope.result.blocks)
            )
              break;
            blocks.push(
              ...envelope.result.blocks.filter(
                (block): block is BlockValue & { readonly latest?: boolean } =>
                  isObject(block) &&
                  typeof block.id === "string" &&
                  typeof block.version === "string" &&
                  Array.isArray(block.operations),
              ),
            );
            if (
              envelope.result.truncated !== true ||
              typeof envelope.result.next !== "string"
            ) {
              complete = envelope.result.truncated !== true;
              break;
            }
            after = envelope.result.next;
          }
          const latestById = new Map<string, string>();
          if (complete) {
            for (const block of blocks) {
              const current = latestById.get(block.id);
              if (
                current === undefined ||
                compareVersions(block.version, current) > 0
              )
                latestById.set(block.id, block.version);
            }
          }
          const built = customBlockTools(
            complete
              ? blocks.map((block) => ({
                  ...block,
                  latest: latestById.get(block.id) === block.version,
                }))
              : [],
            staticNames,
          );
          customTools = built.tools;
          customTargets = built.targets;
        } catch {
          customTools = [];
          customTargets = new Map();
        }
      }
    }
  }
  const policy: McpToolPolicy | undefined =
    agent === undefined
      ? undefined
      : {
          allows: (name) =>
            AGENT_MCP_TOOLS.has(name) || customTargets.has(name),
          called: (name, allowed) =>
            writeAgentAudit("mcp", name, allowed ? "allowed" : "denied", agent),
        };
  if (isUnified) {
    const allowedProjects = authorized!;
    const admittedList = admittedProjects(env);
    const unifiedTools = hostedMcpTools("unified");
    const exposedTools =
      profile === "compact" ? UNIFIED_COMPACT_TOOLS : unifiedTools;
    const canWrite = [...allowedProjects.values()].some((role) =>
      roleAllows(role, "write"),
    );
    const run: McpRun = (op, input, toolName) => {
      if (!isObject(input))
        return Promise.resolve(
          toolError(400, "INPUT_INVALID", "Tool arguments must be an object"),
        );
      if (op === LIST_PROJECTS_TOOL.op)
        return Promise.resolve(
          Response.json({
            ok: true,
            result: { projects: [...allowedProjects.keys()] },
          }),
        );
      const first =
        [...allowedProjects].find(([, role]) => roleAllows(role, "write")) ??
        [...allowedProjects][0]!;
      if (
        visible &&
        typeof input.project === "string" &&
        admittedList.includes(input.project) &&
        !visible.includes(input.project)
      )
        return Promise.resolve(bindingRefusal());
      const resolved: ProjectResolution =
        op === FEEDBACK_TOOL.op && input.project === undefined
          ? { project: first[0], role: first[1] }
          : resolveProject(input, admittedList, allowedProjects);
      if ("error" in resolved) return Promise.resolve(resolved.error);
      if (
        writeTool(unifiedTools, toolName) &&
        !roleAllows(resolved.role, "write")
      )
        return Promise.resolve(viewerWriteRefusal());
      return op === FEEDBACK_TOOL.op
        ? submit(resolved.project, withoutProject(input))
        : forwardIntent(resolved.project, op, withoutProject(input));
    };
    const routed = withCatalogProfile(
      profile,
      unifiedTools,
      customTargets,
      canWrite,
      policy,
      run,
    );
    return mcpRpc(request, routed, policy, {
      tools: exposedTools,
      visibleTools: visibleTools(exposedTools, [...allowedProjects.values()]),
      projectArg: allowedProjects.size > 1 ? "required" : "optional",
    });
  }
  const pinnedProject = project!;
  const pinnedTools = hostedMcpTools("pinned", customTools);
  const exposedTools =
    profile === "compact" ? PINNED_COMPACT_TOOLS : pinnedTools;
  const run: McpRun = (op, input, toolName) => {
    if (writeTool(pinnedTools, toolName) && !roleAllows(pinnedRole!, "write"))
      return Promise.resolve(viewerWriteRefusal());
    if (op === "cloud.block-invoke") {
      const target =
        toolName === undefined ? undefined : customTargets.get(toolName);
      if (target !== undefined)
        return forward(pinnedProject, op, { ...target, args: input });
    }
    return op === FEEDBACK_TOOL.op
      ? submit(pinnedProject, input)
      : isObject(input)
        ? forwardIntent(pinnedProject, op, input)
        : forward(pinnedProject, op, input);
  };
  const routed = withCatalogProfile(
    profile,
    pinnedTools,
    customTargets,
    roleAllows(pinnedRole!, "write"),
    policy,
    run,
  );
  return mcpRpc(request, routed, policy, {
    tools: exposedTools,
    visibleTools: visibleTools(exposedTools, [pinnedRole!]),
    ...(parsedBody === undefined ? {} : { parsedBody }),
    ...(refusal === undefined ? {} : { refusal }),
  });
}
