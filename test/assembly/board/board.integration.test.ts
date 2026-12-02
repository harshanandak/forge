import { expect, test } from "bun:test";
import { board } from "@vercel/board";
import type { Discovery, Me } from "@vercel/board";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import expected from "./conformance.expect.json" with { type: "json" };

const bin = fileURLToPath(
  new URL("../../../dist/bin/forge.js", import.meta.url),
);
const tokenVariable = "TEST_FORGE_BOARD_BOOTSTRAP";
const timeout = 15_000;

function command(args: string[]) {
  return spawnSync("node", [bin, "board", "serve", ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout,
    env: { ...process.env, [tokenVariable]: "" },
  });
}

test(
  "board serve advertises the port and environment variable name flags",
  () => {
    const result = command(["--help"]);
    expect(result.stdout).toContain("Usage: forge board serve");
    expect(result.stdout).toContain("--port");
    expect(result.stdout).toContain("--token-env");
    expect(result.status).toBe(0);
  },
  timeout,
);

test(
  "board serve refuses to listen with a missing bootstrap token",
  () => {
    const result = command(["--token-env", tokenVariable]);
    expect(result.stderr).toContain(tokenVariable);
    expect(result.stdout).toBe("");
    expect(result.status).toBe(1);
  },
  timeout,
);

test(
  "board serve rejects malformed ports without echoing arguments",
  () => {
    const marker = randomUUID();
    const result = command(["--port", marker]);
    expect(result.stderr).toContain("Invalid Board port");
    expect((result.stdout + result.stderr).includes(marker)).toBe(false);
    expect(result.status).toBe(1);
  },
  timeout,
);

async function withBoard(run: (url: string, token: string) => Promise<void>) {
  const token = randomUUID();
  const server = spawn(
    "node",
    [bin, "board", "serve", "--port", "0", "--token-env", tokenVariable],
    {
      env: { ...process.env, [tokenVariable]: token },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const closed = once(server, "close");
  const lines = createInterface(server.stdout);
  let output = "";
  server.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  server.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  try {
    const url = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(5_000) }).then(
        ([line]: unknown[]) => (typeof line === "string" ? line : ""),
      ),
      closed.then(() => ""),
    ]);
    expect(url.startsWith("http://127.0.0.1:")).toBe(true);
    await run(url, token);
  } finally {
    lines.close();
    server.kill();
    await closed;
    expect(output.includes(token)).toBe(false);
  }
}

const deferredRoutes = {
  channels: "/channels",
  messages: "/messages?channel=conformance",
  threads: "/threads",
  events: "/events",
  search: "/threads?q=conformance",
  schedules: "/schedules",
  tasks: "/tasks",
  grants: "/grants",
  schemas: "/schemas",
  attachments: "/attachments/example",
  watchers: "/watchers",
  sync: "/sync/find",
};

test(
  "Board SDK discovers Forge and the wire reports exactly the declared skips",
  () =>
    withBoard(async (url, token) => {
      const env = {
        BOARD_URL: process.env.BOARD_URL,
        BOARD_TOKEN: process.env.BOARD_TOKEN,
      };
      process.env.BOARD_URL = url;
      process.env.BOARD_TOKEN = token;
      try {
        const client = board();
        const discovery = {
          url,
          audience: url,
          team_id: null,
          project_id: null,
          sync: [],
        } satisfies Partial<Discovery>;
        expect(await client.discovery()).toMatchObject(discovery);
        const identity = {
          principal: "board:forge",
          kind: "deployment",
          profile: null,
          can: {},
        } satisfies Partial<Me>;
        expect(await client.me()).toMatchObject(identity);
      } finally {
        for (const [name, value] of Object.entries(env)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
      const observed = { passed: ["discovery"], skipped: [] as string[] };
      for (const [name, route] of Object.entries(deferredRoutes)) {
        const response = await fetch(url + route, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(3_000),
        });
        if (response.status === 501) {
          expect(await response.json()).toMatchObject({
            error: {
              code: "not_implemented",
              message: expect.any(String) as unknown,
            },
          });
          observed.skipped.push(name);
        } else {
          expect(response.status, name).toBe(200);
          observed.passed.push(name);
        }
      }
      expect(observed).toEqual(expected);
    }),
  timeout,
);

function wire(url: string, path: string, headers: string[], method = "GET") {
  return new Promise<{ status: number | undefined; body: unknown }>(
    (resolve, reject) => {
      const outgoing = request(
        url,
        { path, method, headers, signal: AbortSignal.timeout(3_000) },
        (incoming) => {
          incoming.setEncoding("utf8");
          let text = "";
          incoming.on("data", (chunk: string) => {
            text += chunk;
          });
          incoming.on("error", reject);
          incoming.on("end", () => {
            try {
              resolve({
                status: incoming.statusCode,
                body: JSON.parse(text) as unknown,
              });
            } catch (error) {
              reject(
                error instanceof Error
                  ? error
                  : new Error("Invalid response JSON."),
              );
            }
          });
        },
      );
      outgoing.on("error", reject);
      outgoing.end();
    },
  );
}

test(
  "Board ingress checks Host and target, authenticates requests, and preserves Forge authority",
  () =>
    withBoard(async (url, token) => {
      const host = ["Host", new URL(url).host];
      const authenticated = [...host, "Authorization", `Bearer ${token}`];
      const bad = [
        { path: "/", headers: [], status: 403, code: "forbidden" },
        {
          path: "/",
          headers: ["Host", "example.test"],
          status: 403,
          code: "forbidden",
        },
        {
          path: "/",
          headers: [...host, ...host],
          status: 403,
          code: "forbidden",
        },
        {
          path: "//elsewhere.test/me",
          headers: host,
          status: 400,
          code: "invalid_request",
        },
        {
          path: "/tasks/%2E%2e/me",
          headers: authenticated,
          status: 400,
          code: "invalid_request",
        },
        { path: "/me", headers: host, status: 401, code: "unauthorized" },
        {
          path: "/me",
          headers: [...host, "Authorization", "Bearer wrong"],
          status: 401,
          code: "unauthorized",
        },
        {
          path: "/me",
          headers: [...authenticated, "Authorization", "Bearer wrong"],
          status: 401,
          code: "unauthorized",
        },
        {
          path: "/absent",
          headers: authenticated,
          status: 404,
          code: "not_found",
        },
        {
          path: "/me",
          headers: authenticated,
          method: "POST",
          status: 404,
          code: "not_found",
        },
        {
          path: "/tasks/1/complete",
          headers: authenticated,
          method: "POST",
          status: 403,
          code: "forge_authority_required",
        },
        {
          path: "/tasks/1/complete",
          headers: host,
          method: "POST",
          status: 401,
          code: "unauthorized",
        },
        {
          path: "/messages",
          headers: [
            ...authenticated,
            "Content-Length",
            "1048577",
            "Expect",
            "100-continue",
          ],
          method: "POST",
          status: 413,
          code: "payload_too_large",
        },
        {
          path: "/tasks/1/renew",
          headers: authenticated,
          method: "POST",
          status: 501,
          code: "not_implemented",
        },
      ];
      for (const { path, headers, method, status, code } of bad) {
        expect(await wire(url, path, headers, method), path).toMatchObject({
          status,
          body: { error: { code, message: expect.any(String) as unknown } },
        });
      }
      expect((await wire(url, "/", host)).status).toBe(200);
      expect((await wire(url, "/me", authenticated)).status).toBe(200);
    }),
  timeout,
);
