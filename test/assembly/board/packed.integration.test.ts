import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { windowsPrivateFiles } from "../../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../../src/adapters/store-sqlite/private-files.ts";
import { packedConsumer } from "../../integration/packed-consumer.ts";
import { closeChild } from "../../node-fixtures/async-handlers/deadline.mjs";
import { removeQuietly } from "../../spawn-budget.ts";

const tokenEnv = "TEST_FORGE_PACKED_BOARD_TOKEN";
const tokenPattern = /^fbt_[A-Za-z0-9_-]{43}$/;
const embeddedTokenPattern = /fbt_[A-Za-z0-9_-]{43}/;
const cliTimeout = 20_000;
const readyTimeout = 10_000;
const shutdownTimeout = 5_000;
const testTimeout = 60_000;

function nodeBinary(): string {
  const node = Bun.which("node");
  if (!node) throw new Error("Node runtime required for packed board test");
  return node;
}

function redact(text: string, secrets: readonly string[]): string {
  let clean = text;
  for (const secret of secrets)
    if (secret) clean = clean.replaceAll(secret, "[redacted]");
  return clean;
}

async function requestJson(
  origin: string,
  path: string,
  token: string,
  method = "GET",
) {
  const response = await fetch(origin + path, {
    method,
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5_000),
  });
  return { status: response.status, body: await response.json() };
}

test(
  "integration: packed forge manages board tokens and serves board on Node",
  async () => {
    const consumer = packedConsumer();
    const bin = join(
      consumer,
      "node_modules",
      "@southbrick",
      "forge",
      "dist",
      "bin",
      "forge.js",
    );
    const node = nodeBinary();
    const work = mkdtempSync(
      join(realpathSync(tmpdir()), "forge-packed-board-"),
    );
    const project = join(work, "project");
    const home = join(work, "home");
    const forgeHome = join(work, "forge-home");
    const device = join(work, "device");
    const bootstrapToken = randomUUID();
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      HOME: home,
      USERPROFILE: home,
      FORGE_HOME: forgeHome,
      FORGE_DEVICE_ROOT: device,
      FORGE_DAEMON: "0",
      [tokenEnv]: bootstrapToken,
    };
    const secrets: string[] = [bootstrapToken];
    let server: ReturnType<typeof spawn> | undefined;
    let closed: Promise<unknown[]> | undefined;
    let lines: ReturnType<typeof createInterface> | undefined;
    let output = "";
    let bodyFailed = true;
    try {
      const security =
        process.platform === "win32"
          ? privateFileGuard(windowsPrivateFiles(), {
              requireOwner: true,
              protectDirectories: false,
            })
          : undefined;
      security?.directory(work, true);
      mkdirSync(join(project, ".forge"), { recursive: true, mode: 0o700 });
      security?.directory(project, true);
      mkdirSync(home, { recursive: true, mode: 0o700 });
      mkdirSync(forgeHome, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(project, ".forge", "config.yaml"),
        JSON.stringify({
          schemaVersion: "forge.config/1",
          blocks: { board: { source: { builtin: "forge/board" } } },
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(project, ".forge", "project.json"),
        JSON.stringify({ schema: 1, id: randomUUID() }),
        { mode: 0o600 },
      );
      const runCli = (...args: string[]) => {
        const result = spawnSync(node, [bin, ...args], {
          cwd: project,
          env,
          encoding: "utf8",
          timeout: cliTimeout,
          windowsHide: true,
        });
        expect(result.error).toBeUndefined();
        expect(embeddedTokenPattern.test(result.stdout + result.stderr)).toBe(
          false,
        );
        return result;
      };
      const cli = (...args: string[]) => {
        const result = runCli(...args);
        expect(result.status, redact(result.stderr, secrets)).toBe(0);
        return JSON.parse(result.stdout) as {
          ok: boolean;
          result: Record<string, unknown>;
        };
      };

      const tokenFile = join(project, "worker.token");
      let issuedToken: string | undefined;
      if (process.platform === "darwin") {
        const refused = runCli(
          "board",
          "token",
          "create",
          "--name",
          "worker",
          "--kind",
          "agent",
          "--out",
          "worker.token",
        );
        expect(refused.status).not.toBe(0);
        expect(JSON.parse(refused.stdout)).toMatchObject({
          ok: false,
          error: { code: "UNAVAILABLE" },
        });
        expect(existsSync(tokenFile)).toBe(false);
        expect(cli("board", "token", "list")).toMatchObject({
          ok: true,
          result: { tokens: [] },
        });
      } else {
        const created = cli(
          "board",
          "token",
          "create",
          "--name",
          "worker",
          "--kind",
          "agent",
          "--out",
          "worker.token",
        );
        expect(created).toMatchObject({
          ok: true,
          result: { name: "worker", kind: "agent", revoked: false },
        });
        const tokenId = String(created.result.id);
        issuedToken = readFileSync(tokenFile, "utf8");
        expect(tokenPattern.test(issuedToken)).toBe(true);
        secrets.push(issuedToken);
        expect(created.result.id).toBeTruthy();

        expect(cli("board", "token", "list")).toMatchObject({
          ok: true,
          result: {
            tokens: [
              { id: tokenId, name: "worker", kind: "agent", revoked: false },
            ],
          },
        });
        expect(cli("board", "token", "revoke", "--id", tokenId)).toMatchObject({
          ok: true,
          result: { revoked: true },
        });
        expect(cli("board", "token", "list")).toMatchObject({
          ok: true,
          result: {
            tokens: [
              { id: tokenId, name: "worker", kind: "agent", revoked: true },
            ],
          },
        });
      }

      server = spawn(
        node,
        [bin, "board", "serve", "--port", "0", "--token-env", tokenEnv],
        {
          cwd: project,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      closed = once(server, "close");
      lines = createInterface(server.stdout!);
      for (const stream of [server.stdout!, server.stderr!])
        stream.on("data", (chunk: Buffer) => (output += chunk.toString()));

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), readyTimeout);
      const ready = await Promise.race([
        once(lines, "line", { signal: controller.signal }).then(
          ([line]) =>
            JSON.parse(String(line)) as {
              ok?: boolean;
              result?: { origin?: string };
            },
        ),
        closed.then(() => undefined),
      ]).finally(() => {
        clearTimeout(timer);
        controller.abort();
      });
      const origin = ready?.result?.origin;
      expect(origin, redact(output, secrets)).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+$/,
      );
      expect(Number(new URL(origin!).port)).toBeGreaterThan(0);

      expect(await requestJson(origin!, "/me", bootstrapToken)).toMatchObject({
        status: 200,
        body: {
          actor: "forge:agent:board-bootstrap",
          principal: "forge:agent:board-bootstrap",
          profile: null,
          can: { "*": ["read", "post", "react", "label"] },
        },
      });
      if (issuedToken !== undefined)
        expect(await requestJson(origin!, "/me", issuedToken)).toEqual({
          status: 401,
          body: {
            error: { code: "unauthorized", message: "Token required." },
          },
        });
      expect(
        await requestJson(
          origin!,
          "/tasks/demo/complete",
          bootstrapToken,
          "POST",
        ),
      ).toEqual({
        status: 403,
        body: {
          error: {
            code: "forge_authority_required",
            message:
              "Forge keeps this decision. It needs an owner approval or a verified receipt, which a Board request cannot carry. Use forge.",
          },
        },
      });
      bodyFailed = false;
    } finally {
      lines?.close();
      try {
        if (server && closed) {
          if (server.exitCode === null && server.signalCode === null)
            server.kill("SIGTERM");
          await closeChild(
            server,
            closed,
            shutdownTimeout,
            "packed board serve",
            () => redact(output, secrets),
          );
        }
      } finally {
        removeQuietly(work);
      }
      if (!bodyFailed)
        for (const secret of secrets)
          expect(
            output.includes(secret),
            "packed board output contained a secret",
          ).toBe(false);
    }
  },
  testTimeout,
);
