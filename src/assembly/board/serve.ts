import { createHash, timingSafeEqual } from "node:crypto";
import { validateWithSchema, type JsonSchema } from "../../contract/schema.ts";
import type {
  InvocationRequest,
  ResultEnvelope,
} from "../../generated/types.ts";
import { failure } from "../../surface/result.ts";
import { record, success } from "../../surface/dispatch.ts";
import { cloudBinding } from "../cloud-binding.ts";
import { boardRoutes, forgePrincipal, type BoardCaller } from "./routes.ts";

const bearer = /^[A-Za-z0-9._~+/-]+=*$/;
const tokenEnvDefault = "FORGE_BOARD_TOKEN";
const bindDefault = "127.0.0.1";
const nonLoopbackTokenMinLength = 32;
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
      can: {},
    },
    allows: () => false,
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
): Promise<ResultEnvelope> {
  const invalid = (message: string) => failure("INPUT_INVALID", message);
  if (request.dryRun || validateWithSchema(inputSchema, request.input).length)
    return invalid("Invalid Board arguments. See forge board serve --help.");
  const {
    port = 0,
    bind = bindDefault,
    tokenEnv = tokenEnvDefault,
    publicUrl,
    allowHost,
  } = request.input as ServeInput;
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
  const loopback = bind === bindDefault || bind === "::1";
  if (!loopback) {
    if (url?.protocol !== "https:")
      return invalid("Non-loopback Board requires an HTTPS --public-url.");
    if (
      !allowHost?.some((host) => host.toLowerCase() === url.host.toLowerCase())
    )
      return invalid("Include the public URL host in --allow-host.");
  }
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
  if (!token || !bearer.test(token))
    return invalid(`Set ${tokenEnv} to a valid Board bearer token.`);
  if (!loopback && token.length < nonLoopbackTokenMinLength)
    return invalid(
      `Set ${tokenEnv} to a Board bearer token of at least ${nonLoopbackTokenMinLength} characters for a non-loopback bind.`,
    );
  const startup = new AbortController();
  const timer = setTimeout(() => startup.abort(), timeoutMs);
  try {
    const { listenBoardHttp } =
      await import("../../adapters/board-http/index.ts");
    const publicOrigin = url?.href.replace(/\/+$/, "");
    const handler = boardRoutes(bootstrap(token), publicOrigin);
    const hosts = allowHost === undefined ? {} : { hosts: allowHost };
    const origin = await listenBoardHttp(port, handler, {
      bind,
      ...hosts,
      startupSignal: startup.signal,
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
