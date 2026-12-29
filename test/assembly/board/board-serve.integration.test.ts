import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import type { ConformanceReport } from "@vercel/board/conformance";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { messageRoutes } from "../../../src/assembly/board/messages.ts";
import type { BoardCaller } from "../../../src/assembly/board/routes.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { bindingFor, PROJECT_ID } from "../cloud-fixture.ts";
import { removeQuietly } from "../../spawn-budget.ts";
import { projectTemp } from "../../support/project-temp.ts";
import { comparePinnedBoardOutcomes } from "./conformance.ts";
import outcomes from "./conformance-outcomes.json" with { type: "json" };

const bin = fileURLToPath(
  new URL("../../../dist/bin/forge.js", import.meta.url),
);
const tokenEnv = "TEST_FORGE_BOARD_BOOTSTRAP";
const publicUrl = "https://board.example.test";
const remoteBind = ["--bind", "0.0.0.0", "--public-url", publicUrl];
const allowedHost = ["--allow-host", '["board.example.test"]'];
const timeout = 15_000;

function expectOnlyConfig(root: string) {
  expect(readdirSync(root, { recursive: true }).sort()).toEqual([
    ".forge",
    join(".forge", "config.yaml"),
  ]);
}

function enableBoard(root: string) {
  mkdirSync(join(root, ".forge"), { mode: 0o700 });
  writeFileSync(
    join(root, ".forge/config.yaml"),
    "schemaVersion: forge.config/1\nblocks:\n  board:\n    source:\n      builtin: forge/board\n",
    { mode: 0o600 },
  );
}

const profileFixtureRoots: string[] = [];

afterAll(() => {
  for (const profile of profileFixtureRoots) removeQuietly(profile);
});

function fixture() {
  const root = mkdtempSync(join(projectTemp(), "forge-board-serve-"));
  const profile = mkdtempSync(join(tmpdir(), "forge-board-profile-"));
  profileFixtureRoots.push(profile);
  enableBoard(root);
  const token = randomUUID();
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^VERCEL(?:_|$)/i.test(key),
      ),
    ),
    FORGE_DEVICE_ROOT: join(profile, "device"),
    HOME: join(profile, "home"),
    USERPROFILE: join(profile, "home"),
    [tokenEnv]: token,
  };
  const argv = [bin, "board", "serve", "--port", "0", "--token-env", tokenEnv];
  return { root, token, env, argv };
}

function authorityDiagnostic(root: string, lines: string[]): string[] {
  const phase = lines.findLast((line) =>
    line.includes(" project authority BEGIN "),
  );
  const start = phase?.match(/ BEGIN start (\d+)$/);
  if (!start) return [];
  const elapsed = Date.now() - Number(start[1]);
  const label = `project authority BEGIN pending for ${elapsed} ms`;
  try {
    const probe = new Database(join(root, ".forge/authority.lock"), {
      readwrite: true,
      create: false,
    });
    try {
      probe.run("PRAGMA busy_timeout=0");
      probe.run("BEGIN IMMEDIATE");
      return [label + " - free at probe"];
    } finally {
      probe.close();
    }
  } catch (error) {
    return [
      label +
        (error instanceof Error &&
        "code" in error &&
        error.code === "SQLITE_BUSY"
          ? " - busy at probe"
          : " - probe unavailable"),
    ];
  }
}

interface BoardTraceContext {
  readonly root: string;
  serverOutput(): string;
  readonly clientEvents: string[];
}

const boardTrace = new AsyncLocalStorage<BoardTraceContext>();

function extractBoardTiming(output: string): string[] {
  return output.match(/^BOARD_TIMING \d+ [a-zA-Z0-9 -]+$/gm) ?? [];
}

let boardRequests = 0;

function classifyBoardTimeout(
  serverLines: readonly string[],
  requestId: string,
): string {
  const requestServerLines = serverLines.filter((line) =>
    line.endsWith(` request ${requestId}`),
  );
  if (!requestServerLines.some((line) => / server received /.test(line)))
    return "request never reached the server";
  if (requestServerLines.some((line) => / response headers /.test(line)))
    return "answer was written but not received";
  return "server was slow";
}

async function withBoard(
  run: (origin: string, setup: ReturnType<typeof fixture>) => Promise<void>,
  args: string[] = [],
  shutdown: NodeJS.Signals = "SIGTERM",
  checkFiles = expectOnlyConfig,
  reuse?: ReturnType<typeof fixture>,
  preload?: string,
  timing = true,
) {
  const setup = reuse ?? fixture();
  const { root, token, env, argv } = setup;
  if (process.platform === "win32" && checkFiles !== expectOnlyConfig) {
    const device = LocalState.deviceRecords(env.FORGE_DEVICE_ROOT);
    const lease = await device.acquire(true);
    await lease.close();
  }
  const timingPreload = new URL("./store-timing.fixture.mjs", import.meta.url);
  const server = spawn(
    "node",
    [
      ...(timing ? ["--import", timingPreload.href] : []),
      ...(preload ? ["--import", preload] : []),
      ...argv,
      ...args,
    ],
    {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const closed = once(server, "close");
  const lines = createInterface(server.stdout);
  let output = "";
  for (const stream of [server.stdout, server.stderr])
    stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
  try {
    const ready = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(5000) }).then(
        ([line]) => JSON.parse(String(line)) as { result?: { origin: string } },
      ),
      closed.then(() => undefined),
    ]);
    expect(
      ready?.result?.origin,
      output
        .replaceAll(token, "[board token]")
        .replaceAll(root, "[checkout path]"),
    ).toMatch(/^http:\/\//);
    try {
      await boardTrace.run(
        { root, serverOutput: () => output, clientEvents: [] },
        () => run(ready!.result!.origin, setup),
      );
    } catch (cause) {
      if (
        !timing ||
        (cause instanceof Error && /^Board .+ timed out \(/.test(cause.message))
      )
        throw cause;
      const trace = extractBoardTiming(output);
      throw new Error(
        trace.length > 0 ? trace.join("\n") : "No Board timing markers",
        { cause },
      );
    }
    checkFiles(root);
    return ready!.result!.origin;
  } finally {
    lines.close();
    server.kill(shutdown);
    await closed;
    if (!reuse) removeQuietly(root);
    expect(output.includes(token)).toBe(false);
  }
}

async function wire(
  origin: string,
  path: string,
  headers?: Record<string, string>,
  method = "GET",
  requestBody?: string,
) {
  const ctx = boardTrace.getStore();
  const requestId = String((boardRequests += 1));
  const operation = `${method} ${path.split("?")[0]}`;
  const label = `${operation} request ${requestId}`;
  ctx?.clientEvents.push(
    `CLIENT_TIMING ${Math.round(performance.now())} start ${label}`,
  );
  const response = await fetch(origin + path, {
    method,
    headers: { ...headers, "x-board-trace": requestId },
    ...(requestBody === undefined ? {} : { body: requestBody }),
    signal: AbortSignal.timeout(3000),
  }).catch((cause: unknown) => {
    if (cause instanceof Error && cause.name === "TimeoutError") {
      ctx?.clientEvents.push(
        `CLIENT_TIMING ${Math.round(performance.now())} timeout ${label}`,
      );
      const afterLines = ctx ? extractBoardTiming(ctx.serverOutput()) : [];
      const diagnosis = classifyBoardTimeout(afterLines, requestId);
      const details = ctx
        ? [
            ...ctx.clientEvents,
            ...authorityDiagnostic(ctx.root, afterLines),
            ...(afterLines.length > 0
              ? afterLines
              : ["No Board timing markers"]),
          ].join("\n")
        : "";
      throw new Error(
        `Board ${operation} timed out (${diagnosis})${details ? `\n${details}` : ""}`,
        { cause },
      );
    }
    ctx?.clientEvents.push(
      `CLIENT_TIMING ${Math.round(performance.now())} error ${label}`,
    );
    throw cause;
  });
  ctx?.clientEvents.push(
    `CLIENT_TIMING ${Math.round(performance.now())} end ${label} ${response.status}`,
  );
  const body: unknown = await response.json();
  return { status: response.status, body };
}

const discovery = (url: string) => ({
  version: "0.64.0",
  url,
  audience: url,
  team_id: null,
  project_id: null,
  sync: [],
});

test(
  "the built Board command serves SDK discovery and bootstrap identity",
  () =>
    withBoard(async (origin, { token, env, root }) => {
      expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:/);
      const smoke = await new Promise<{ status: unknown; stdout: string }>(
        (resolve, reject) => {
          const sdk = import.meta.resolve("@vercel/board");
          const child = spawn(
            "node",
            [
              "--input-type=module",
              "--eval",
              `
        import { board } from ${JSON.stringify(sdk)};
        const client = board();
        console.log(JSON.stringify([await client.discovery(), await client.me()]));
      `,
            ],
            {
              cwd: root,
              env: { ...env, BOARD_URL: origin, BOARD_TOKEN: token },
              stdio: ["ignore", "pipe", "ignore"],
              signal: AbortSignal.timeout(5000),
              windowsHide: true,
            },
          );
          let stdout = "";
          child.stdout.on(
            "data",
            (chunk: Buffer) => (stdout += chunk.toString()),
          );
          child.once("error", reject);
          child.once("close", (status) => resolve({ status, stdout }));
        },
      );
      expect(smoke.status).toBe(0);
      expect(JSON.parse(smoke.stdout)).toMatchObject([
        discovery(origin),
        {
          actor: "forge:agent:board-bootstrap",
          principal: "forge:agent:board-bootstrap",
          profile: null,
          can: { "*": ["read", "post", "react", "label"] },
        },
      ]);
    }),
  timeout,
);

test(
  "all deferred Board 0.64.0 routes return their reference error codes",
  () =>
    withBoard(async (origin, { token }) => {
      const headers = { authorization: `Bearer ${token}` };
      for (const [method, code, paths] of [
        ["GET", "no_files", ["/attachments/example"]],
        ["GET", "no_grants", ["/grants", "/grants/explain"]],
        ["GET", "no_managed_sync", ["/syncs"]],
        ["GET", "no_scheduler", ["/schedules"]],
        ["GET", "no_schemas", ["/schemas", "/schemas/example"]],
        ["GET", "no_tasks", ["/tasks", "/tasks/batch/example"]],
        [
          "GET",
          "not_implemented",
          [
            "/messages/example/sync",
            "/links",
            "/inbox/example",
            "/inbox/example/next",
            "/sync/threads/example",
            "/sync/find",
            "/sync/copies",
            "/sources/example/read",
            "/watchers",
            "/watchers/matches",
          ],
        ],
        [
          "POST",
          "no_files",
          [
            "/attachments",
            "/attachments/uploads",
            "/attachments/uploads/example",
          ],
        ],
        [
          "POST",
          "no_grants",
          [
            "/grants",
            "/grants/batch",
            "/grants/example/update",
            "/grants/example/revoke",
          ],
        ],
        ["POST", "no_managed_sync", ["/syncs", "/syncs/example/remove"]],
        ["POST", "no_scheduler", ["/schedules", "/schedules/example/cancel"]],
        ["POST", "no_schemas", ["/schemas"]],
        [
          "POST",
          "no_tasks",
          [
            "/tasks",
            "/tasks/batch",
            "/tasks/claim",
            "/tasks/example/claim",
            "/tasks/example/renew",
            "/tasks/example/release",
            "/tasks/example/fail",
            "/tasks/example/block",
            "/tasks/example/unblock",
            "/tasks/example/reopen",
            "/tasks/example/assign",
            "/tasks/example/needs",
            "/tasks/example/cancel",
          ],
        ],
        [
          "POST",
          "not_implemented",
          [
            "/inbox/example",
            "/inbox/example/example/ack",
            "/sync/imports",
            "/sync/receipts",
            "/sources/example/join",
            "/webhooks/example",
            "/watchers",
            "/watchers/matches/example/ack",
          ],
        ],
      ] as const)
        for (const path of paths)
          expect(
            await wire(origin, path, headers, method),
            `${method} ${path}`,
          ).toMatchObject({
            status: 501,
            body: { error: { code, message: expect.any(String) as unknown } },
          });

      for (const [method, path] of [
        ["GET", "/tasks/example/claim"],
        ["POST", "/messages/example/sync"],
        ["POST", "/events"],
        ["GET", "/attachments/example/other"],
        ["DELETE", "/messages/example"],
      ] as const)
        expect(
          await wire(origin, path, headers, method),
          `${method} ${path}`,
        ).toMatchObject({
          status: 404,
          body: { error: { code: "not_found" } },
        });
    }),
  timeout,
);

test(
  "thread searches return the unsupported-search code",
  () =>
    withBoard(async (origin, { token }) => {
      const headers = { authorization: `Bearer ${token}` };
      for (const query of ["text=probe", "q=probe", "channel=probe%2F"])
        expect(await wire(origin, `/threads?${query}`, headers), query).toEqual(
          {
            status: 501,
            body: {
              error: {
                code: "not_supported",
                message: "Search is unavailable.",
              },
            },
          },
        );
    }),
  timeout,
);

test(
  "Board channels persist, list by canonical path and page beyond a 2048-character path",
  () =>
    withBoard(
      async (origin, { root, token }) => {
        const headers = {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        };
        const read = (query = "") => wire(origin, `/channels${query}`, headers);
        const write = (body: string) =>
          wire(origin, "/channels", headers, "POST", body);
        expect(await read()).toEqual({
          status: 200,
          body: { channels: [], cursor: "0", next: null },
        });
        expectOnlyConfig(root);
        const path = "ops/" + "a".repeat(2044);
        const channel = { path };
        for (const body of [
          '{"path":"Ops/invalid"}',
          JSON.stringify({ path: path + "a" }),
          JSON.stringify({ path: "ops", unexpected: true }),
          "[".repeat(33) + "0" + "]".repeat(33),
        ])
          expect((await write(body)).status).toBe(400);
        expect(
          (await read(`?after=${encodeURIComponent(path + "a")}`)).status,
        ).toBe(400);
        expect((await read(`?after=${"~".repeat(1025)}`)).status).toBe(400);
        expectOnlyConfig(root);

        for (const name of ["outside", "ops/z"])
          expect(await write(JSON.stringify({ path: name }))).toMatchObject({
            status: 201,
            body: { channel: { path: name }, created: true },
          });
        expect(await write(JSON.stringify({ path }))).toEqual({
          status: 201,
          body: { channel, created: true },
        });
        expect(await write(JSON.stringify({ path }))).toEqual({
          status: 200,
          body: { channel, created: false },
        });

        expect(await read("?prefix=ops%2F&limit=1")).toEqual({
          status: 200,
          body: { channels: [channel], cursor: "3", next: path },
        });
        expect(
          await read(
            `?prefix=ops%2F&limit=1&after=${encodeURIComponent(path)}`,
          ),
        ).toEqual({
          status: 200,
          body: {
            channels: [{ path: "ops/z" }],
            cursor: "3",
            next: null,
          },
        });
      },
      [],
      "SIGTERM",
      (root) =>
        expect(readdirSync(join(root, ".forge"))).toContain("state.sqlite"),
    ),
  timeout,
);

const channelRequest = (origin: string, token: string, path?: string) =>
  wire(
    origin,
    "/channels",
    { authorization: `Bearer ${token}` },
    path === undefined ? "GET" : "POST",
    path === undefined ? undefined : JSON.stringify({ path }),
  );

test(
  "a first channel POST interrupted during store initialization leaves the store usable",
  async () => {
    const setup = fixture();
    const preload = new URL("./interrupt-store.fixture.mjs", import.meta.url)
      .href;
    try {
      await withBoard(
        async (origin, { token }) => {
          await expect(
            channelRequest(origin, token, "interrupted"),
          ).rejects.toThrow();
          expect(await channelRequest(origin, token, "first")).toMatchObject({
            status: 201,
            body: { channel: { path: "first" }, created: true },
          });
        },
        [],
        "SIGTERM",
        () => {},
        setup,
        preload,
        true,
      );
      await withBoard(
        async (origin, { token }) => {
          expect(await channelRequest(origin, token, "second")).toMatchObject({
            status: 201,
            body: { channel: { path: "second" }, created: true },
          });
          expect(await channelRequest(origin, token)).toMatchObject({
            status: 200,
            body: { channels: [{ path: "first" }, { path: "second" }] },
          });
        },
        [],
        "SIGTERM",
        () => {},
        setup,
        undefined,
        true,
      );
    } finally {
      removeQuietly(setup.root);
    }
  },
  timeout,
);

test(
  "Board refuses reads and writes when the registered project store is missing; on Windows the open store cannot be renamed away and Board keeps serving it",
  () =>
    withBoard(
      async (origin, { root, token }) => {
        expect(await channelRequest(origin, token, "retained")).toMatchObject({
          body: { created: true },
        });
        const store = join(root, ".forge/state.sqlite");
        const displaced = join(root, "displaced.sqlite");
        if (process.platform === "win32") {
          let refused: unknown;
          try {
            renameSync(store, displaced);
          } catch (error) {
            refused = (error as NodeJS.ErrnoException).code;
          }
          expect(refused).toBe("EBUSY");
          expect(
            await channelRequest(origin, token, "replacement"),
          ).toMatchObject({ body: { created: true } });
          expect(await channelRequest(origin, token)).toMatchObject({
            status: 200,
          });
          expect(readdirSync(join(root, ".forge"))).toContain("state.sqlite");
          return;
        }
        renameSync(store, displaced);
        for (const path of [undefined, "replacement"])
          expect(await channelRequest(origin, token, path)).toMatchObject({
            status: 503,
            body: { error: { code: "unavailable" } },
          });
        expect(readdirSync(join(root, ".forge"))).not.toContain("state.sqlite");
      },
      [],
      "SIGTERM",
      () => {},
      undefined,
      undefined,
      true,
    ),
  timeout,
);

test(
  "Board posts and replies commit the message, channel, head and event together",
  () =>
    withBoard(
      async (origin, { root, token }) => {
        const headers = { authorization: `Bearer ${token}` };
        const post = (input: object) =>
          wire(origin, "/messages", headers, "POST", JSON.stringify(input));
        const read = (path: string) => wire(origin, path, headers);
        const code = (status: number, value: string) => ({
          status,
          body: { error: { code: value } },
        });
        for (const input of [
          { channel: "Bad Channel", text: "invalid" },
          { channel: "ops", text: "x".repeat(10001) },
          { channel: "ops", text: " " },
          { channel: "ops", text: "invalid", id: "x".repeat(129) },
          { channel: "ops", text: "invalid", labels: { nested: 2 } },
          { channel: "ops", text: "invalid", after: "1" },
          { channel: "ops", text: "invalid", attachments: ["file"] },
        ])
          expect(await post(input)).toMatchObject(code(400, "invalid_request"));
        const deep =
          '{"channel":"ops","text":"invalid","extra":' +
          "[".repeat(33) +
          "0" +
          "]".repeat(33) +
          "}";
        expect(
          await wire(origin, "/messages", headers, "POST", deep),
        ).toMatchObject(code(400, "invalid_request"));
        expect(await read("/messages/missing")).toMatchObject(
          code(404, "message_not_found"),
        );
        expectOnlyConfig(root);

        const rootPost = { channel: "ops/board", text: "root", id: "root/a" };
        const first = await post(rootPost);
        expect(first).toMatchObject({
          status: 201,
          body: { message: { id: "1", text: "root", re: null, version: 1 } },
        });
        expect(await post({ ...rootPost, text: "different" })).toEqual(first);
        expect(await read("/posts/root%2Fa")).toEqual({
          ...first,
          status: 200,
        });
        expect(await read("/messages/1")).toMatchObject({
          status: 200,
          body: { message: { id: "1", text: "root" } },
        });
        expect(await post({ ...rootPost, channel: "ops/other" })).toMatchObject(
          code(409, "duplicate_id"),
        );
        expect(
          await post({ re: "1", text: "conflict", id: "root/a" }),
        ).toMatchObject(code(409, "duplicate_id"));
        const racing = await Promise.all(
          ["one", "two"].map((id) =>
            post({
              re: "1",
              after: "1",
              text: "reply",
              id,
              labels: { state: "open" },
            }),
          ),
        );
        expect(racing.map(({ status }) => status).sort()).toEqual([201, 409]);
        expect(racing.find(({ status }) => status === 409)).toMatchObject(
          code(409, "newer_message"),
        );
        expect(racing.find(({ status }) => status === 201)).toMatchObject({
          body: { message: { id: "2", re: "1", labels: { state: "open" } } },
        });
        const retry = await post({
          re: "1",
          after: "1",
          text: "reply",
          id: racing[0]?.status === 201 ? "one" : "two",
        });
        expect(retry).toEqual(racing.find(({ status }) => status === 201)!);
        expect(await read("/channels")).toMatchObject({
          body: { channels: [{ path: "ops/board" }] },
        });
        const state = new LocalState(join(root, ".forge", "state.sqlite"));
        try {
          const lease = await state.acquire(false);
          try {
            expect(
              lease.value
                ?.listRange("~builtin/board", {
                  from: "ev:",
                  to: "ev;",
                  limit: 3,
                })
                .map(({ value }) => value),
            ).toMatchObject([
              { type: "message.posted", message: { id: "1" } },
              {
                type: "message.posted",
                message: { id: "2", labels: { state: "open" } },
              },
            ]);
          } finally {
            await lease.close();
          }
        } finally {
          await state.close();
        }
      },
      [],
      "SIGTERM",
      (root) =>
        expect(readdirSync(join(root, ".forge"))).toContain("state.sqlite"),
    ),
  timeout,
);

for (const removal of ["tombstoned before lookup", "removed before commit"]) {
  test(
    `Board refuses a reply when its parent is ${removal}`,
    async () => {
      const state = new LocalState(":memory:");
      try {
        const actor = { kind: "agent", id: "test" } as const;
        const principal = "forge:agent:test";
        const caller: BoardCaller = {
          actor,
          me: {
            actor: principal,
            principal,
            kind: "agent",
            handle: actor.id,
            name: "Test",
            avatar: null,
            profile: null,
            expiresAt: null,
            can: { "*": ["read", "post", "react", "label"] },
          },
          allows: () => true,
        };
        const owner = (await state.open(true))!.client("~builtin/board", actor);
        let beforeCommit: (() => void) | undefined;
        const client: typeof owner = {
          ...owner,
          putManyRemoving(entries, removals, options) {
            const inject = beforeCommit;
            beforeCommit = undefined;
            inject?.();
            return owner.putManyRemoving(entries, removals, options);
          },
        };
        const route = messageRoutes(async (_write, _actor, _signal, run) =>
          run(client),
        ).find(({ method }) => method === "POST")!;
        const post = (input: object) =>
          route.handle(
            {
              path: "/messages",
              query: new URLSearchParams(),
              body: new TextEncoder().encode(JSON.stringify(input)),
              signal: new AbortController().signal,
            },
            caller,
          );
        expect(
          await post({ channel: "ops", text: "root", id: "root" }),
        ).toMatchObject({ status: 201, body: { message: { id: "1" } } });
        const parent = owner.list("msg:")[0]!;
        const expectRevision = parent.revision;
        const parentRemoval = removal === "removed before commit";
        if (parentRemoval) {
          beforeCommit = () => owner.delete(parent.key, { expectRevision });
        } else {
          owner.put(
            parent.key,
            { ...(parent.value as object), deleted: true },
            { expectRevision },
          );
        }
        const rows = () =>
          owner
            .list()
            .filter(({ key }) => !parentRemoval || key !== parent.key);
        const before = rows();
        const response = await post({ re: "1", text: "reply", id: "reply" });
        expect({
          response,
          rows: rows(),
          parentRemoved: owner.get(parent.key) === undefined,
        }).toEqual({
          response: {
            status: 404,
            body: {
              error: {
                code: "message_not_found",
                message: "Message not found.",
              },
            },
          },
          rows: before,
          parentRemoved: parentRemoval,
        });
      } finally {
        await state.close();
      }
    },
    timeout,
  );
}

const boardHeaders = (token: string) => ({ authorization: `Bearer ${token}` });
const postMessage = (origin: string, token: string, input: object) =>
  wire(origin, "/messages", boardHeaders(token), "POST", JSON.stringify(input));
const keepBoardState = (root: string) =>
  expect(readdirSync(join(root, ".forge"))).toContain("state.sqlite");

test(
  "Board channel message pages resume in order and remain read-only",
  () =>
    withBoard(
      async (origin, { root, token }) => {
        const list = (query: string) =>
          wire(origin, "/messages?channel=ops&" + query, boardHeaders(token));
        const empty = await list("limit=1");
        expect(empty).toEqual({
          status: 200,
          body: { messages: [], cursor: "0" },
        });
        expectOnlyConfig(root);
        for (const channel of ["ops", "ops/sub", "ops", "ops"])
          expect(
            (await postMessage(origin, token, { channel, text: channel }))
              .status,
          ).toBe(201);
        expect(await list("after=0&limit=2")).toMatchObject({
          status: 200,
          body: {
            messages: [{ id: "1" }, { id: "3" }],
            cursor: "3",
            next: "3",
          },
        });
        expect(await list("after=3")).toMatchObject({
          status: 200,
          body: { messages: [{ id: "4" }], cursor: "4" },
        });
        const last = (await list("after=3&limit=1")).body;
        expect(last).toMatchObject({ messages: [{ id: "4" }], cursor: "4" });
        expect(last).not.toHaveProperty("next");
        expect(await list("after=4&limit=1")).toEqual({
          status: 200,
          body: { messages: [], cursor: "4" },
        });
        expect(await list("limit=2")).toMatchObject({
          status: 200,
          body: { messages: [{ id: "3" }, { id: "4" }], cursor: "4" },
        });
        expect(await list("after=" + "9".repeat(128))).toMatchObject({
          status: 200,
          body: { messages: [] },
        });
        for (const after of [
          "",
          "-1",
          "1e2",
          "9".repeat(129),
          "9".repeat(1025),
        ])
          expect(await list("after=" + after)).toMatchObject({
            status: 400,
            body: { error: { code: "invalid_cursor" } },
          });
      },
      [],
      "SIGTERM",
      keepBoardState,
    ),
  timeout,
);

test(
  "the pinned Board runner passes the rows covered by channel, post and thread routes",
  () =>
    withBoard(
      async (origin, { token, env, root }) => {
        const cli = fileURLToPath(
          new URL("./cli.mjs", import.meta.resolve("@vercel/board")),
        );
        const { stdout } = await promisify(execFile)(
          "node",
          [cli, "conformance", "--json"],
          {
            cwd: root,
            env: { ...env, BOARD_URL: origin, BOARD_TOKEN: token },
            windowsHide: true,
          },
        ).catch((error: unknown) => {
          if (
            error instanceof Error &&
            "stdout" in error &&
            typeof error.stdout === "string" &&
            error.stdout
          )
            return { stdout: error.stdout };
          throw error;
        });
        const report = JSON.parse(stdout) as ConformanceReport;
        comparePinnedBoardOutcomes(report, outcomes, 32);
      },
      [],
      "SIGTERM",
      keepBoardState,
    ),
  timeout,
);

test(
  "Board thread reads by reply ID return the root and page its replies",
  () =>
    withBoard(
      async (origin, { token }) => {
        for (const target of [
          { channel: "ops" },
          { channel: "elsewhere" },
          { re: "1" },
          { re: "3" },
        ])
          expect(
            (await postMessage(origin, token, { ...target, text: "posted" }))
              .status,
          ).toBe(201);
        const read = (path: string) =>
          wire(origin, "/messages/" + path, boardHeaders(token));
        expect(await read("3?limit=1")).toMatchObject({
          status: 200,
          body: { message: { id: "1" }, replies: [{ id: "4" }], schedules: [] },
        });
        expect(await read("1?after=1&limit=1")).toMatchObject({
          status: 200,
          body: { message: { id: "1" }, replies: [{ id: "3" }], next: "3" },
        });
        const last = await read("1?after=3&limit=1");
        expect(last).toMatchObject({
          status: 200,
          body: { message: { id: "1" }, replies: [{ id: "4" }], cursor: "4" },
        });
        expect(last.body).not.toHaveProperty("next");
        expect(await read("1?after=4&limit=1")).toMatchObject({
          status: 200,
          body: { message: { id: "1" }, replies: [], cursor: "4" },
        });
        expect((await read("1?after=4&limit=1")).body).not.toHaveProperty(
          "next",
        );
        expect(await read("1?after=2")).toMatchObject({
          status: 400,
          body: { error: { code: "invalid_request" } },
        });
        expect(await read("1?after=" + "9".repeat(129))).toMatchObject({
          status: 400,
          body: { error: { code: "invalid_cursor" } },
        });
        expect((await read("999")).status).toBe(404);
      },
      [],
      "SIGTERM",
      keepBoardState,
    ),
  timeout,
);

test(
  "Board stores a unique handle as a mention and preserves unknown handles and code",
  () =>
    withBoard(
      async (origin, { token }) => {
        const code =
          "`@board-bootstrap` and ``@board-bootstrap``\n~~~ts\n@board-bootstrap\n~~~";
        const containers =
          "> ~~~\n> @board-bootstrap\n> ~~~\n\n- ~~~\n  @board-bootstrap\n  ~~~";
        const input = {
          channel: "ops",
          id: "mention",
          text: `Hi @BOARD-BOOTSTRAP, @nobody and ${code}\n\n${containers}\n\nAgain @board-bootstrap.`,
        };
        const sent = await postMessage(origin, token, input);
        const text = `Hi @[forge:agent:board-bootstrap], @nobody and ${code}\n\n${containers}\n\nAgain @[forge:agent:board-bootstrap].`;
        expect(sent).toMatchObject({
          status: 201,
          body: {
            message: { text },
            mentions: [
              {
                written: "@BOARD-BOOTSTRAP",
                actor: { id: "forge:agent:board-bootstrap" },
                candidates: [],
              },
              { written: "@nobody", actor: null, candidates: [] },
            ],
          },
        });
        expect(await postMessage(origin, token, input)).toEqual(sent);
        expect(
          await wire(origin, "/messages/1", boardHeaders(token)),
        ).toMatchObject({
          status: 200,
          body: { message: { text } },
        });
      },
      [],
      "SIGTERM",
      keepBoardState,
    ),
  timeout,
);

test(
  "Board preserves indented Markdown code and resolves mentions in paragraph continuations",
  () =>
    withBoard(
      async (origin, { token }) => {
        const code = [
          "    @board-bootstrap\n\t@board-bootstrap",
          ">     @board-bootstrap\n>         @board-bootstrap",
          "- Example:\n\n      @board-bootstrap\n  \t\t@board-bootstrap",
          "> - Example:\n>\n>       @board-bootstrap",
        ].join("\n\n");
        const sent = await postMessage(origin, token, {
          channel: "ops",
          text: `${code}\n\nAsk @board-bootstrap\n    and @board-bootstrap.`,
        });
        expect(sent).toMatchObject({
          status: 201,
          body: {
            message: {
              text: `${code}\n\nAsk @[forge:agent:board-bootstrap]\n    and @[forge:agent:board-bootstrap].`,
            },
            mentions: [
              {
                written: "@board-bootstrap",
                actor: { id: "forge:agent:board-bootstrap" },
              },
            ],
          },
        });
      },
      [],
      "SIGTERM",
      keepBoardState,
    ),
  timeout,
);

test(
  "Board preserves CR-only fences and resolves mentions between escaped backticks",
  () =>
    withBoard(
      async (origin, { token }) => {
        const handle = "@board-bootstrap";
        const mention = "@[forge:agent:board-bootstrap]";
        const crFence = `~~~\r${handle}\r~~~\r\r`;
        const examples = [
          [`${crFence}${handle}`, `${crFence}${mention}`],
          ["\\` " + handle + " \\`", "\\` " + mention + " \\`"],
          ["\\\\` " + handle + " \\`", "\\\\` " + handle + " \\`"],
          ["Code `\r\n" + handle + " `", "Code `\r\n" + handle + " `"],
        ];
        const results = [];
        for (const [text] of examples) {
          results.push(
            await postMessage(origin, token, { channel: "ops", text }),
          );
        }
        expect(results).toMatchObject(
          examples.map(([, text]) => ({
            status: 201,
            body: { message: { text } },
          })),
        );
      },
      [],
      "SIGTERM",
      keepBoardState,
    ),
  timeout,
);

test(
  "Board resolves another visible actor and replays a mention after its handle becomes ambiguous",
  async () => {
    const state = new LocalState(":memory:");
    try {
      const owner = await state.open(true);
      const route = messageRoutes(async (_write, actor, _signal, run) =>
        run(owner!.client("~builtin/board", actor)),
      ).find(({ method }) => method === "POST")!;
      const post = (id: string, handle: string, input: object) => {
        const principal = `forge:agent:${id}` as const;
        const caller: BoardCaller = {
          actor: { kind: "agent", id },
          me: {
            actor: principal,
            principal,
            kind: "agent",
            handle,
            name: id,
            avatar: null,
            profile: null,
            expiresAt: null,
            can: { "*": ["read", "post", "react", "label"] },
          },
          allows: (_permission, channel) =>
            id !== "author" || channel === "ops",
        };
        return route.handle(
          {
            path: "/messages",
            query: new URLSearchParams(),
            body: new TextEncoder().encode(JSON.stringify(input)),
            signal: new AbortController().signal,
          },
          caller,
        );
      };
      expect(
        (await post("peer", "on-call", { channel: "ops", text: "available" }))
          .status,
      ).toBe(201);
      expect(
        (
          await post("hidden", "secret", {
            channel: "private",
            text: "available",
          })
        ).status,
      ).toBe(201);
      const input = { channel: "ops", id: "stable", text: "@on-call @secret" };
      const first = await post("author", "author", input);
      expect(first).toMatchObject({
        status: 201,
        body: {
          message: { text: "@[forge:agent:peer] @secret" },
          mentions: [
            {
              written: "@on-call",
              actor: { id: "forge:agent:peer" },
              candidates: [],
            },
            { written: "@secret", actor: null, candidates: [] },
          ],
        },
      });
      expect(
        (await post("second", "on-call", { channel: "ops", text: "available" }))
          .status,
      ).toBe(201);
      expect(await post("author", "author", input)).toEqual(first);
      expect(
        await post("author", "author", { ...input, id: "fresh" }),
      ).toMatchObject({
        status: 201,
        body: {
          message: { text: "@on-call @secret" },
          mentions: [
            {
              written: "@on-call",
              actor: null,
              candidates: expect.arrayContaining([
                expect.objectContaining({ id: "forge:agent:peer" }),
                expect.objectContaining({ id: "forge:agent:second" }),
              ]) as unknown,
            },
            { written: "@secret", actor: null },
          ],
        },
      });
      expect(
        (await post("peer", "renamed", { channel: "ops", text: "renamed" }))
          .status,
      ).toBe(201);
      const digest = (value: string) =>
        createHash("sha256").update(value).digest("hex");
      const peer = `board-actor:${digest("forge:agent:peer")}`;
      const index = owner!.client("~builtin/board", {
        kind: "agent",
        id: "author",
      });
      expect(index.get(`by-handle:${digest("renamed")}`)?.value).toEqual([
        peer,
      ]);
      expect(index.get(`by-handle:${digest("on-call")}`)?.value).toEqual([
        `board-actor:${digest("forge:agent:second")}`,
      ]);
      expect(await post("author", "author", input)).toEqual(first);
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "bearer verification precedes deferred, forbidden and unknown routes",
  () =>
    withBoard(async (origin, { token }) => {
      const headers = { authorization: `Bearer ${token}` };
      for (const [path, method] of [
        ["/me", "GET"],
        ["/channels", "GET"],
        ["/channels", "POST"],
        ["/tasks", "GET"],
        ["/openapi.json", "GET"],
        ["/avatars/probe", "GET"],
        ["/absent", "GET"],
        ["/wake", "POST"],
        ["/", "POST"],
        ["/tasks/1/complete", "POST"],
      ] as const)
        expect(await wire(origin, path, undefined, method), path).toMatchObject(
          {
            status: 401,
            body: { error: { code: "unauthorized" } },
          },
        );
      for (const authorization of [
        `Bearer wrong`,
        `Bearer ${token}, Bearer ${token}`,
      ])
        expect((await wire(origin, "/me", { authorization })).status).toBe(401);
      for (const [path, method] of [
        ["/openapi.json", "GET"],
        ["/avatars", "GET"],
        ["/avatars/probe", "GET"],
        ["/absent", "GET"],
        ["/wake", "POST"],
      ] as const)
        expect(await wire(origin, path, headers, method), path).toMatchObject({
          status: 404,
          body: { error: { code: "not_found" } },
        });
      expect(await wire(origin, "/tasks/1/complete", headers, "POST")).toEqual({
        status: 403,
        body: {
          error: {
            code: "forge_authority_required",
            message:
              "Forge keeps this decision. It needs an owner approval or a verified receipt, which a Board request cannot carry. Use forge.",
          },
        },
      });
      expect(
        await wire(origin, "/me", {
          ...headers,
          "x-board-profile": "other",
          "x-forwarded-user": "owner",
        }),
      ).toMatchObject({
        status: 200,
        body: {
          principal: "forge:agent:board-bootstrap",
          profile: "other",
          can: { "*": ["read", "post", "react", "label"] },
        },
      });
    }),
  timeout,
);

test(
  "missing and invalid bearers are refused before an upload starts",
  () =>
    withBoard(async (origin) => {
      for (const headers of [
        { "content-length": "16" },
        {
          "content-length": "16",
          expect: "100-continue",
          authorization: "Bearer incorrect",
        },
      ]) {
        const upload = request(origin + "/messages", {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(3000),
        });
        let continued = false;
        upload.on("continue", () => (continued = true));
        const received = once(upload, "response");
        upload.flushHeaders();
        const [response] = (await received) as [IncomingMessage];
        response.resume();
        expect(response.statusCode).toBe(401);
        expect(continued).toBe(false);
      }
    }),
  timeout,
);

test(
  "IPv4 loopback binds do not require a public URL",
  () =>
    withBoard(
      async (origin) => {
        expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:/);
        expect(await wire(origin, "/")).toEqual({
          status: 200,
          body: discovery(origin),
        });
      },
      ["--bind", "127.0.0.1"],
    ),
  timeout,
);

test(
  "Board passes 127.0.0.2 to the listener without a public URL",
  () => {
    const { root, env, argv } = fixture();
    try {
      const preload = `import { Server } from 'node:net';
        Server.prototype.listen = function ({ host }) {
          if (host !== '127.0.0.2') throw new Error('Unexpected bind address');
          throw Object.assign(new Error(), { code: 'EADDRNOTAVAIL' });
        };`;
      const result = spawnSync(
        "node",
        [
          "--import",
          `data:text/javascript,${encodeURIComponent(preload)}`,
          ...argv,
          "--bind",
          "127.0.0.2",
        ],
        { cwd: root, env, encoding: "utf8", timeout: 5000, windowsHide: true },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        error: {
          code: "UNAVAILABLE",
          message: "Unable to start the Board listener (EADDRNOTAVAIL).",
        },
      });
      expectOnlyConfig(root);
    } finally {
      removeQuietly(root);
    }
  },
  timeout,
);

test(
  "an explicit HTTPS URL and allowed host permit non-loopback and fix discovery",
  () =>
    withBoard(
      async (origin) => {
        const local = origin.replace("0.0.0.0", "127.0.0.1");
        const headers = {
          host: "BOARD.EXAMPLE.TEST",
          forwarded: "host=other.example.test;proto=http",
          "x-forwarded-host": "other.example.test",
        };
        expect(origin).toMatch(/^http:\/\/0\.0\.0\.0:/);
        expect(await wire(local, "/", headers)).toEqual({
          status: 200,
          body: discovery(publicUrl),
        });
        expect(
          (await wire(local, "/", { host: "other.example.test" })).status,
        ).toBe(403);
        expect(
          (await wire(local, "/", { ...headers, origin: publicUrl })).status,
        ).toBe(403);
      },
      [...remoteBind, ...allowedHost],
    ),
  timeout,
);

test(
  "Board refuses each missing non-loopback prerequisite and missing bootstrap token",
  () => {
    const { root, env, argv } = fixture();
    try {
      for (const [args, variable, message] of [
        [
          ["--bind", "localhost", "--public-url", publicUrl, ...allowedHost],
          env[tokenEnv],
          "IP literal for --bind",
        ],
        [
          ["--bind", "0.0.0.0", "--allow-host", '["board.example.test"]'],
          env[tokenEnv],
          "HTTPS --public-url",
        ],
        [
          ["--bind", "0.0.0.0", "--public-url", publicUrl],
          env[tokenEnv],
          "--allow-host",
        ],
        [
          [...remoteBind, "--allow-host", '["other.example.test"]'],
          env[tokenEnv],
          "--allow-host",
        ],
        [
          [
            "--bind",
            "0.0.0.0",
            "--public-url",
            "http://board.example.test",
            "--allow-host",
            '["board.example.test"]',
          ],
          env[tokenEnv],
          "HTTPS --public-url",
        ],
        [["--allow-host", '[""]'], env[tokenEnv], "Invalid Board arguments"],
        [
          ["--allow-host", '["board.example.test"]'],
          env[tokenEnv],
          "Use --public-url",
        ],
        [
          [...remoteBind, ...allowedHost],
          "short-board-token",
          "at least 32 characters",
        ],
        [[], "", tokenEnv],
      ] as const) {
        const result = spawnSync("node", [...argv, ...args], {
          cwd: root,
          env: { ...env, [tokenEnv]: variable },
          encoding: "utf8",
          timeout: 5000,
          windowsHide: true,
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(6);
        expect(result.stdout).toContain(message);
        expect((result.stdout + result.stderr).includes(env[tokenEnv])).toBe(
          false,
        );
      }
      expectOnlyConfig(root);
    } finally {
      removeQuietly(root);
    }
  },
  timeout,
);

test.each([
  [
    [...remoteBind, ...allowedHost],
    "a" + "=".repeat(31),
    "at least 32 characters",
  ],
  [[], "a".repeat(1025), "at most 1024 characters"],
] as const)(
  "Board rejects bootstrap input outside the bearer length bounds (%s)",
  (args, token, message) => {
    const { root, env, argv } = fixture();
    try {
      const result = spawnSync("node", [...argv, ...args], {
        cwd: root,
        env: { ...env, [tokenEnv]: token },
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(6);
      expect((result.stdout + result.stderr).includes(token)).toBe(false);
      expect(result.stdout).toContain(message);
      expectOnlyConfig(root);
    } finally {
      removeQuietly(root);
    }
  },
  timeout,
);

test(
  "listener startup reports known socket codes and keeps arbitrary diagnostics private",
  () => {
    const { root, env, argv, token } = fixture();
    try {
      for (const [code, message] of [
        ["EADDRINUSE", "Unable to start the Board listener (EADDRINUSE)."],
        [token, "Unable to start the Board listener."],
      ]) {
        const preload = `import { Server } from 'node:net';
          Server.prototype.listen = function () {
            throw Object.assign(new Error(process.env[${JSON.stringify(tokenEnv)}]), {
              code: process.env.TEST_LISTENER_ERROR,
            });
          };`;
        const result = spawnSync(
          "node",
          [
            "--import",
            `data:text/javascript,${encodeURIComponent(preload)}`,
            ...argv,
          ],
          {
            cwd: root,
            env: { ...env, TEST_LISTENER_ERROR: code },
            encoding: "utf8",
            timeout: 5000,
            windowsHide: true,
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({
          error: { code: "UNAVAILABLE", message },
        });
        expect((result.stdout + result.stderr).includes(token)).toBe(false);
      }
      expectOnlyConfig(root);
    } finally {
      removeQuietly(root);
    }
  },
  timeout,
);

test(
  "a listener that never becomes ready stops at the configured startup deadline",
  () => {
    const { root, env, argv } = fixture();
    try {
      appendFileSync(
        join(root, ".forge/config.yaml"),
        "    operationTimeouts:\n      board.serve: 50\n",
      );
      const preload = `import { Server } from 'node:net';
        Server.prototype.listen = function () { return this; };`;
      const result = spawnSync(
        "node",
        [
          "--import",
          `data:text/javascript,${encodeURIComponent(preload)}`,
          ...argv,
        ],
        { cwd: root, env, encoding: "utf8", timeout: 5000, windowsHide: true },
      );
      expect(result.error).toBeUndefined();
      expect(JSON.parse(result.stdout)).toMatchObject({
        error: {
          code: "INVOCATION_TIMEOUT",
          message: "Board listener startup timed out.",
        },
      });
      expectOnlyConfig(root);
    } finally {
      removeQuietly(root);
    }
  },
  timeout,
);

test(
  "catalog call cannot start Board or create local state",
  () => {
    const { root, env } = fixture();
    try {
      const preload = `import { Server } from 'node:net';
        Server.prototype.listen = function () {
          throw new Error("Unexpected listener");
        };`;
      const result = spawnSync(
        "node",
        [
          "--import",
          `data:text/javascript,${encodeURIComponent(preload)}`,
          bin,
          "catalog",
          "call",
          "--input",
          JSON.stringify({ op: "board.serve", input: { tokenEnv } }),
        ],
        { cwd: root, env, encoding: "utf8", timeout: 5000, windowsHide: true },
      );
      expect(result.error).toBeUndefined();
      expect(JSON.parse(result.stdout)).toMatchObject({
        error: {
          code: "UNAVAILABLE",
          message:
            "This operation requires a direct foreground Forge CLI invocation.",
        },
      });
      expectOnlyConfig(root);
    } finally {
      removeQuietly(root);
    }
  },
  timeout,
);

test(
  "a nested cloud-bound checkout refuses before listen without creating local state",
  () => {
    const { root, env, argv } = fixture();
    try {
      expect(
        spawnSync("git", ["-C", root, "init", "--quiet"], {
          env,
          windowsHide: true,
          timeout: 5000,
        }).status,
      ).toBe(0);
      mkdirSync(join(root, "nested"));
      enableBoard(join(root, "nested"));
      writeFileSync(
        join(root, ".forge/project.json"),
        JSON.stringify({ schema: 1, id: PROJECT_ID }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(root, ".forge/cloud.json"),
        JSON.stringify(bindingFor()),
        { mode: 0o600 },
      );
      const before = readdirSync(root, { recursive: true }).sort();
      const binding = readFileSync(join(root, ".forge/cloud.json"));
      const preload = `import { Server } from 'node:net';
        import { writeFileSync } from 'node:fs';
        Server.prototype.listen = function () {
          writeFileSync(${JSON.stringify(join(root, "listener-started"))}, "");
          throw new Error("Unexpected listener");
        };`;
      const result = spawnSync(
        "node",
        [
          "--import",
          `data:text/javascript,${encodeURIComponent(preload)}`,
          ...argv,
        ],
        {
          cwd: join(root, "nested"),
          env,
          encoding: "utf8",
          timeout: 5000,
          windowsHide: true,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        error: {
          code: "UNAVAILABLE",
          message: "Board cannot serve a Forge cloud-bound project.",
        },
      });
      expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);
      expect(readFileSync(join(root, ".forge/cloud.json"))).toEqual(binding);
    } finally {
      removeQuietly(root);
    }
  },
  timeout,
);

test(
  "SIGINT exits the Board CLI and closes its listener",
  async () => {
    const origin = await withBoard(async () => {}, [], "SIGINT");
    await expect(wire(origin, "/")).rejects.toMatchObject({
      code: "ECONNREFUSED",
    });
  },
  timeout,
);

test(
  "timeout classification separates never reached, slow server, and lost answer",
  () => {
    const lines = [
      "BOARD_TIMING 10 server received POST request 1",
      "BOARD_TIMING 11 server received POST request 11",
      "BOARD_TIMING 15 device records open end",
      "BOARD_TIMING 20 response headers 201 request 11",
    ];
    expect(classifyBoardTimeout(lines, "2")).toBe(
      "request never reached the server",
    );
    expect(classifyBoardTimeout(lines, "1")).toBe("server was slow");
    expect(classifyBoardTimeout(lines, "11")).toBe(
      "answer was written but not received",
    );
  },
  timeout,
);

test(
  "a stalled POST reports server was slow with client and server timing markers",
  () => {
    const stall = `import { registerHooks } from "node:module";
      registerHooks({
        load(url, context, next) {
          const loaded = next(url, context);
          if (!url.endsWith("/state-families.js")) return loaded;
          return {
            ...loaded,
            source: "await new Promise((resolve) => setTimeout(resolve, 3500).unref());\\n" + loaded.source,
          };
        },
      });`;
    const preload = `data:text/javascript,${encodeURIComponent(stall)}`;
    return withBoard(
      async (origin, { token }) => {
        let caught: unknown;
        try {
          await channelRequest(origin, token, "slow");
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        const message = (caught as Error).message;
        expect(message).toContain(
          "Board POST /channels timed out (server was slow)",
        );
        expect(message).toMatch(
          /CLIENT_TIMING \d+ start POST \/channels request \d+/,
        );
        expect(message).toMatch(
          /CLIENT_TIMING \d+ timeout POST \/channels request \d+/,
        );
        expect(message).toMatch(
          /BOARD_TIMING \d+ server received POST request \d+/,
        );
      },
      [],
      "SIGTERM",
      () => {},
      undefined,
      preload,
    );
  },
  timeout,
);

test(
  "a held project authority reports a pending BEGIN and contention at timeout",
  () =>
    withBoard(
      async (origin, { root, token }) => {
        const holder = new Database(join(root, ".forge/authority.lock"));
        try {
          holder.run("BEGIN IMMEDIATE");
          await expect(
            postMessage(origin, token, { channel: "ops", text: "posted" }),
          ).rejects.toThrow(
            /project authority BEGIN pending for \d+ ms - busy at probe/,
          );
        } finally {
          holder.close();
        }
        expect(
          authorityDiagnostic(root, [
            "BOARD_TIMING 1 project authority BEGIN start 1",
          ])[0],
        ).toContain("free at probe");
      },
      [],
      "SIGTERM",
      () => {},
    ),
  timeout,
);
