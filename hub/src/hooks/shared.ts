import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";

export const HOOK_PATHS = {
  session: "/hook/session",
  mode: "/hook/mode",
} as const;
export const HOOK_READ_TOOLS = ["Read", "Glob", "Grep"] as const;
export const HOOK_TIMEOUT_MS = 1_500;
export const hookForgeToolNames = (server: string): readonly string[] =>
  ["hello", "inbox", "ask", "wait", "reply", "report", "send"].map(
    (tool) => `mcp__${server}__${tool}`,
  );

export type ObjectValue = Record<string, unknown>;
type HookInput = ObjectValue & { session_id: string };
type HookReply = { value?: ObjectValue; error?: string };

export function object(value: unknown): ObjectValue | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as ObjectValue;
}

export async function input(): Promise<HookInput | undefined> {
  try {
    const event = object(JSON.parse(await text(process.stdin)));
    const session = event?.session_id;
    if (event && isSession(session)) return { ...event, session_id: session };
  } catch {
    return undefined;
  }
}

export const isId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z]{2,8}_[A-Za-z0-9_-]{1,64}$/.test(value);
export const isSession = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;
export const isMode = (value: unknown): value is "normal" | "reply_only" =>
  value === "normal" || value === "reply_only";

export function serverName(): string | undefined {
  const name = process.env.FORGE_HUB_MCP_SERVER ?? "forge-hub";
  return /^[A-Za-z0-9_-]{1,64}$/.test(name) ? name : undefined;
}

function hubBase(raw: string) {
  const authority = /^https?:\/\/([^/]+)/i.exec(raw)?.[1];
  if (!authority || authority.includes("@") || /[\s\\?#]/.test(raw)) return;
  const url = URL.parse(raw);
  if (!url) return;
  if (raw.endsWith("/") || url.pathname.endsWith("/mcp")) return;
  const loopback = /^(127(?:\.\d{1,3}){3}|\[::1\])$/.test(url.hostname);
  if (url.protocol === "https:" || loopback)
    return url.origin + (url.pathname === "/" ? "" : url.pathname);
}

async function hostKey() {
  const path = process.env.FORGE_HUB_HOST_KEY_FILE;
  if (!path) return undefined;
  const raw = await readFile(path, "utf8").catch(() => "");
  const key = raw.replace(/\r?\n$/, "");
  return /^fhk_[A-Za-z0-9_-]{43}$/.test(key) ? key : undefined;
}

const refusalCodes = [
  "UNAUTHENTICATED",
  "INPUT_INVALID",
  "BLOCK_DISABLED",
  "REQUEST_NOT_ALLOWED",
  "INTERNAL",
];

export async function call(
  route: keyof typeof HOOK_PATHS,
  hostSessionId: string,
  fields: ObjectValue = {},
): Promise<HookReply> {
  const base = hubBase(process.env.FORGE_HUB_URL ?? "");
  if (!base) return { error: "HUB_URL_INVALID" };
  const key = await hostKey();
  if (!key) return { error: "HOST_KEY_UNAVAILABLE" };
  const signal = AbortSignal.timeout(HOOK_TIMEOUT_MS);
  const op = `hub.hook-${route}`;
  try {
    const response = await fetch(base + HOOK_PATHS[route], {
      method: "POST",
      redirect: "error",
      signal,
      body: JSON.stringify({ ...fields, host: "claude", hostSessionId }),
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
      },
    });
    const reply = object(await response.json().catch(() => undefined));
    if (signal.aborted) return { error: "HUB_TIMEOUT" };
    if (reply?.op === op && Array.isArray(reply.warnings)) {
      if (
        response.status === 200 &&
        reply.ok === true &&
        reply.status === "OK" &&
        !("error" in reply)
      ) {
        const value = object(reply.result);
        if (value) return { value };
      }
      if (!response.ok && reply.ok === false && reply.status === "FAIL") {
        const code = object(reply.error)?.code;
        if (typeof code === "string" && refusalCodes.includes(code))
          return { error: code };
      }
    }
    return { error: "INVALID_RESPONSE" };
  } catch {
    return { error: signal.aborted ? "HUB_TIMEOUT" : "HUB_UNREACHABLE" };
  }
}
