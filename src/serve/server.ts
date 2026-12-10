import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { ForgeFailure } from "../contract/failure.ts";
import type { SqlDatabase } from "../ports/store.ts";
import {
  fail,
  fromFailure,
  refusal,
  unknownCommand,
  type ServeReply,
} from "./errors.ts";
import type { ProjectHandle, ProjectStore } from "./project-store.ts";
import { ProjectQueue } from "./queue.ts";
import type { Registry } from "./registry.ts";
import { parseRoute, type Route } from "./router.ts";
import {
  localDeviceTokenIssuer,
  type DeviceIdentity,
  type DeviceTokenIssuer,
} from "./tokens.ts";

export type ServeAuth =
  { readonly kind: "admin" } | ({ readonly kind: "device" } & DeviceIdentity);

export interface ServeCall {
  readonly project: string;
  readonly route: string;
  readonly state: boolean;
  readonly body: string;
  readonly db: SqlDatabase;
  readonly seal: string;
  readonly auth: ServeAuth;
  readonly now: number;
  readonly method: string;
  readonly search: string;
  readonly presented: string | undefined;
}

export type ServeHandler = (call: ServeCall) => Promise<ServeReply>;

export interface ServeOptions {
  readonly registry: Registry;
  readonly projects: ProjectStore;
  readonly handler?: ServeHandler;
  readonly tokens?: DeviceTokenIssuer;
  readonly testV3?: boolean;
  readonly now?: () => number;
  readonly closeRegistry?: () => Promise<void> | void;
}

export interface ServeServer {
  listen(port: number, host?: string): Promise<{ port: number; host: string }>;
  close(): Promise<void>;
}

const bearerOf = (request: IncomingMessage): string | undefined | null => {
  const header: string | string[] | undefined = request.headers.authorization;
  const value: string | undefined =
    typeof header === "string" ? header : header?.[0];
  if (value === undefined) return undefined;
  return /^Bearer (\S+)$/i.exec(value)?.[1] ?? null;
};

async function readBounded(
  request: IncomingMessage,
  max: number,
  code: string,
): Promise<string> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max)
    throw fail(code, `body is over ${max} bytes`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Uint8Array>) {
    const buffer = Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > max) throw fail(code, `body is over ${max} bytes`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

function send(response: ServerResponse, reply: ServeReply): void {
  if (response.destroyed || response.writableEnded) return;
  const body = JSON.stringify(reply.body);
  response.writeHead(reply.status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    connection: "close",
  });
  response.end(body);
}

export function createServeServer(options: ServeOptions): ServeServer {
  const queue = new ProjectQueue();
  const tokens = options.tokens ?? localDeviceTokenIssuer;
  const nowOf = options.now ?? Date.now;
  const inFlight = new Set<Promise<void>>();
  let closePromise: Promise<void> | undefined;
  let serverClosed: Promise<void> | undefined;
  let projectsClosed = false;
  let registryClosed = false;

  const authorize = async (
    route: Extract<Route, { kind: "project" }>,
    handle: ProjectHandle,
    presented: string | undefined | null,
    now: number,
  ): Promise<ServeAuth> => {
    if (route.admin) {
      if (presented === undefined || presented === null)
        throw fail("AUTH_REQUIRED", "A bearer token is required");
      if (!options.registry.isAdmin(presented))
        throw fail("AUTH_INVALID", "An admin token is required");
      return { kind: "admin" };
    }
    if (presented === undefined)
      throw fail("AUTH_REQUIRED", "A bearer token is required");
    if (presented === null)
      throw fail("AUTH_FORBIDDEN", "Commands need a device token");
    if (!tokens.wellFormed(presented))
      throw fail("AUTH_FORBIDDEN", "Commands need a device token");
    return {
      kind: "device",
      ...(await tokens.authorize(handle.db, handle.seal, presented, now)),
    };
  };

  const dispatch = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const rawUrl = request.url ?? "";
    const pathname = rawUrl.split("?", 1)[0] ?? "";
    const queryAt = rawUrl.indexOf("?");
    const search = queryAt >= 0 ? rawUrl.slice(queryAt) : "";
    const route = parseRoute(request.method ?? "", pathname);
    if (route.kind === "healthz") {
      send(response, { status: 200, body: { ok: true } });
      return;
    }
    if (route.kind === "unknown") {
      send(response, unknownCommand(route.state));
      return;
    }
    const projectId = route.project;
    const presented = bearerOf(request);
    if (route.kind === "test-v3") {
      if (!options.testV3) {
        send(response, unknownCommand());
        return;
      }
      if (presented === undefined || presented === null) {
        send(response, refusal("AUTH_REQUIRED", "A bearer token is required"));
        return;
      }
      if (!options.registry.isAdmin(presented)) {
        send(response, refusal("AUTH_INVALID", "An admin token is required"));
        return;
      }
    }
    try {
      const handle = await options.projects.open(projectId);
      const reply = await queue.run(projectId, async () => {
        if (route.kind === "test-v3") {
          const auth: ServeAuth = { kind: "admin" };
          const body =
            request.method === "POST"
              ? await readBounded(request, 8192, "INPUT_INVALID")
              : "";
          if (options.handler === undefined) return unknownCommand();
          return options.handler({
            project: projectId,
            route: route.route === "" ? "test-v3" : `test-v3/${route.route}`,
            state: false,
            body,
            db: handle.db,
            seal: handle.seal,
            auth,
            now: nowOf(),
            method: request.method ?? "",
            search,
            presented: presented ?? undefined,
          });
        }
        const first = await authorize(route, handle, presented, nowOf());
        const body =
          request.method === "POST"
            ? await readBounded(request, route.maxBody, route.bodyCode)
            : "";
        const auth = await authorize(route, handle, presented, nowOf());
        if (auth.kind !== first.kind)
          throw fail("AUTH_INVALID", "Token is not valid");
        if (options.handler === undefined) return unknownCommand(route.state);
        return options.handler({
          project: projectId,
          route: route.route,
          state: route.state,
          body,
          db: handle.db,
          seal: handle.seal,
          auth,
          now: nowOf(),
          method: request.method ?? "",
          search,
          presented: presented ?? undefined,
        });
      });
      send(response, reply);
    } catch (error) {
      if (error instanceof ForgeFailure) {
        const state = route.kind === "project" && route.state;
        send(response, fromFailure(error, state));
        return;
      }
      send(response, refusal("INTERNAL", "Internal error"));
    }
  };

  const server = createServer((request, response) => {
    const dispatched = dispatch(request, response).catch(() => {
      send(response, refusal("INTERNAL", "Internal error"));
    });
    inFlight.add(dispatched);
    void dispatched.then(
      () => {
        inFlight.delete(dispatched);
      },
      () => {
        inFlight.delete(dispatched);
      },
    );
  });

  const drainRequests = async (): Promise<void> => {
    await queue.drain();
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
      await queue.drain();
    }
  };

  const performClose = async (): Promise<void> => {
    serverClosed ??= new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
    server.closeIdleConnections?.();
    const errors: unknown[] = [];
    try {
      await drainRequests();
    } catch (error) {
      errors.push(error);
    }
    if (!projectsClosed) {
      try {
        await options.projects.closeAll();
        projectsClosed = true;
      } catch (error) {
        errors.push(error);
      }
    }
    if (!registryClosed) {
      try {
        await options.closeRegistry?.();
        registryClosed = true;
      } catch (error) {
        errors.push(error);
      }
    }
    server.closeIdleConnections?.();
    try {
      await serverClosed;
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1)
      throw new AggregateError(errors, "Failed to close serve server");
  };

  return {
    listen(port, host = "127.0.0.1") {
      return new Promise((resolve, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, host, () => {
          server.off("error", rejectListen);
          const address = server.address();
          if (address === null || typeof address === "string") {
            rejectListen(new Error("Serve listener has no TCP address"));
            return;
          }
          resolve({ port: address.port, host: address.address });
        });
      });
    },
    close() {
      closePromise ??= performClose().catch((error: unknown) => {
        closePromise = undefined;
        throw error;
      });
      return closePromise;
    },
  };
}
