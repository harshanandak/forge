import { privateLocation } from "../../adapters/fs/private-location.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { warmFileSecurity } from "../state.ts";
import { validateWithSchema, type JsonSchema } from "../../contract/schema.ts";
import type {
  InvocationRequest,
  ResultEnvelope,
} from "../../generated/types.ts";
import { failure } from "../../surface/result.ts";
import { record, success } from "../../surface/dispatch.ts";
import { cloudBinding } from "../cloud-binding.ts";
import { actorRoutes } from "./actors.ts";
import { channelRoutes } from "./channels.ts";
import { eventRoutes } from "./events.ts";
import { messageRoutes } from "./messages.ts";
import { threadRoutes } from "./threads.ts";
import {
  BoardRefusal,
  boardRoutes,
  forgePrincipal,
  unauthorized,
} from "./routes.ts";
import type { BoardStore } from "./store.ts";
import { temporaryAllows, temporaryCan } from "./temporary-caller.ts";
import type { BoardCaller } from "./routes.ts";

const bearer = /^[A-Za-z0-9._~+/-]+=*$/;
const bindDefault = "127.0.0.1";
const nonLoopbackTokenMinLength = 32;
const maxTokenLength = 1024;
const bindErrors = ["EACCES", "EADDRINUSE", "EADDRNOTAVAIL", "ENOTFOUND"];
interface ServeInput {
  readonly bind?: string;
  readonly port?: number;
  readonly tokenEnv?: string;
  readonly publicUrl?: string;
  readonly allowHost?: readonly string[];
}

const digest = (value: string) => createHash("sha256").update(value).digest();

function profileFailure(message: string) {
  return new BoardRefusal({
    status: 400,
    body: { error: { code: "invalid_profile", message } },
  });
}

function profileCaller(
  base: BoardCaller,
  header: string | null,
): BoardCaller | undefined {
  if (header === null || header.trim() === "") return base;
  const fail = (message: string): never => {
    throw profileFailure(`x-board-profile ${message}`);
  };
  const unquote = (text: string) => {
    if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"'))
      fail("quotes its strings.");
    let out = "";
    for (let at = 1; at < text.length - 1; at++) {
      const char = text[at]!;
      if (char === "\\") {
        const next = text[++at];
        if (at === text.length - 1 || (next !== '"' && next !== "\\"))
          fail("escapes only quotes.");
        out += next;
      } else if (char < " " || char > "~") fail("holds printable ASCII.");
      else out += char;
    }
    return out;
  };
  const segments: string[] = [];
  let current = "";
  let quoted = false;
  let escaped = false;
  for (const char of header) {
    if (char === '"' && !escaped) quoted = !quoted;
    escaped = quoted && char === "\\" && !escaped;
    if (char === ";" && !quoted) {
      segments.push(current);
      current = "";
    } else current += char;
  }
  if (quoted) fail("misses its closing quote.");
  segments.push(current);
  let name = segments[0]!.trim();
  name = name.startsWith('"') ? unquote(name) : name;
  if (!/^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(name))
    throw profileFailure(
      "Profile names start with a letter and use up to 32 letters, numbers, and hyphens.",
    );
  let avatar: string | null = null;
  for (const segment of segments.slice(1)) {
    const at = segment.indexOf("=");
    const key = (at === -1 ? segment : segment.slice(0, at)).trim();
    if (key !== "avatar") continue;
    if (at === -1) fail("gives its avatar in quotes.");
    avatar = unquote(segment.slice(at + 1).trim());
  }
  if (avatar !== null) {
    const url = URL.parse(avatar);
    const local =
      url?.hostname === "localhost" || url?.hostname === "127.0.0.1";
    if (
      !url ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    )
      throw profileFailure("Avatars use https URLs, http only on localhost.");
  }
  const profile = name.toLowerCase();
  return {
    actor: base.actor,
    me: {
      ...base.me,
      actor: `${base.me.principal}+${profile}`,
      kind: "agent",
      handle: `${base.me.handle}/${name}`,
      name,
      avatar,
      profile,
      via: { name: base.me.handle, environment: null },
    },
    allows: (permission, channel) => base.allows(permission, channel),
  };
}

export function bootstrap(token: string) {
  const expected = digest(token);
  const actor = { kind: "agent", id: "board-bootstrap" } as const;
  const principal = forgePrincipal(actor);
  const caller: BoardCaller = {
    actor,
    me: {
      actor: principal,
      principal,
      kind: "agent",
      handle: actor.id,
      name: "Forge Board",
      avatar: null,
      profile: null,
      expiresAt: null,
      can: temporaryCan,
    },
    allows: temporaryAllows,
  };
  return (headers: Headers): BoardCaller | undefined => {
    const value = headers.get("authorization")?.match(/^Bearer ([^ ]+)$/i)?.[1];
    if (value && bearer.test(value) && timingSafeEqual(digest(value), expected))
      return profileCaller(caller, headers.get("x-board-profile"));
  };
}

export async function serveBoard(
  root: string,
  request: InvocationRequest,
  inputSchema: JsonSchema,
  timeoutMs: number,
  store: BoardStore,
  cleanup?: () => Promise<void>,
): Promise<ResultEnvelope> {
  const invalid = (message: string) => failure("INPUT_INVALID", message);
  if (request.dryRun || validateWithSchema(inputSchema, request.input).length)
    return invalid("Invalid Board arguments. See forge board serve --help.");
  const {
    port = 0,
    bind = bindDefault,
    tokenEnv = "FORGE_BOARD_TOKEN",
    publicUrl,
    allowHost,
  } = request.input as ServeInput;
  if (!isIP(bind)) return invalid("Use an IP literal for --bind.");
  const url = URL.parse(publicUrl ?? "");
  if (
    publicUrl !== undefined &&
    (!url ||
      !/^https?:\/\//i.test(publicUrl) ||
      url.username ||
      url.password ||
      /[?#]/.test(publicUrl))
  )
    return invalid("Invalid --public-url. Supply a plain HTTP or HTTPS URL.");
  const loopback = bind.startsWith("127.") || bind === "::1";
  if (!loopback) {
    if (url?.protocol !== "https:")
      return invalid("Non-loopback Board requires an HTTPS --public-url.");
    if (
      !allowHost?.some((host) => host.toLowerCase() === url.host.toLowerCase())
    )
      return invalid("Include the public URL host in --allow-host.");
  }
  if (!url && allowHost) return invalid("Use --public-url with --allow-host.");
  const unavailable = (message: string) => failure("UNAVAILABLE", message);
  try {
    const binding = cloudBinding(root, privateLocation(process.env));
    if (binding.kind === "bound")
      return unavailable("Board cannot serve a Forge cloud-bound project.");
  } catch {
    return unavailable("Board cannot verify the Forge project binding.");
  }
  const token = process.env[tokenEnv];
  if (!token || token.length > maxTokenLength || !bearer.test(token))
    return invalid(
      `Set ${tokenEnv} to a valid Board bearer of at most ${maxTokenLength} characters.`,
    );
  if (!loopback && token.replace(/=+$/, "").length < nonLoopbackTokenMinLength)
    return invalid(
      `Use a Board bearer of at least ${nonLoopbackTokenMinLength} characters before padding.`,
    );
  const startup = new AbortController();
  const timer = setTimeout(() => startup.abort(), timeoutMs);
  function interrupt(): void {
    shutdown("SIGINT");
  }
  function terminate(): void {
    shutdown("SIGTERM");
  }
  function shutdown(received: NodeJS.Signals): void {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    if (cleanup === undefined) return;
    void cleanup()
      .catch(() => undefined)
      .finally(() => {
        process.kill(process.pid, received);
      });
  }
  if (cleanup !== undefined) {
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
  }
  warmFileSecurity();
  try {
    const { listenBoardHttp } =
      await import("../../adapters/board-http/index.ts");
    const authenticate = bootstrap(token);
    const handler = boardRoutes(authenticate, url?.href.replace(/\/+$/, ""), [
      ...channelRoutes(store),
      ...messageRoutes(store),
      ...actorRoutes(store),
      ...threadRoutes(store),
      ...eventRoutes(store),
    ]);
    const known = (headers: Headers) => {
      try {
        return authenticate(headers);
      } catch {
        return true;
      }
    };
    const origin = await listenBoardHttp(port, handler, {
      bind,
      ...(allowHost === undefined ? {} : { hosts: allowHost }),
      startupSignal: startup.signal,
      beforeBody: (method, path, headers) =>
        (method === "GET" && path === "/") || known(headers)
          ? undefined
          : unauthorized,
    });
    return success(request.op, { origin });
  } catch (error) {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    await cleanup?.().catch(() => undefined);
    if (startup.signal.aborted)
      return failure("INVOCATION_TIMEOUT", "Board listener startup timed out.");
    const code = record(error)?.code;
    return unavailable(
      typeof code === "string" && bindErrors.includes(code)
        ? `Unable to start the Board listener (${code}).`
        : "Unable to start the Board listener.",
    );
  } finally {
    clearTimeout(timer);
  }
}
