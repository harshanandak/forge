import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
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
import { boardRoutes, forgePrincipal, unauthorized } from "./routes.ts";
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

function bootstrap(token: string) {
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
  return (headers: Headers) => {
    const value = headers.get("authorization")?.match(/^Bearer ([^ ]+)$/i)?.[1];
    if (value && bearer.test(value) && timingSafeEqual(digest(value), expected))
      return caller;
  };
}

export async function serveBoard(
  root: string,
  request: InvocationRequest,
  inputSchema: JsonSchema,
  timeoutMs: number,
  store: BoardStore,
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
    const binding = cloudBinding(
      root,
      process.env.HOME ?? process.env.USERPROFILE,
    );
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
    const origin = await listenBoardHttp(port, handler, {
      bind,
      ...(allowHost === undefined ? {} : { hosts: allowHost }),
      startupSignal: startup.signal,
      beforeBody: (method, path, headers) =>
        (method === "GET" && path === "/") || authenticate(headers)
          ? undefined
          : unauthorized,
    });
    return success(request.op, { origin });
  } catch (error) {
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
