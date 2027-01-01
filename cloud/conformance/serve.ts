import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const forgeBin = process.env.FORGE_BIN ?? "";
if (forgeBin === "")
  throw new Error("FORGE_BIN must name the packed forge executable");
const rawPort = process.env.SERVE_CONFORMANCE_PORT ?? "18787";
const port = Number(rawPort);
if (
  rawPort.trim() === "" ||
  !Number.isSafeInteger(port) ||
  port < 1 ||
  port > 65_535
)
  throw new Error(
    `SERVE_CONFORMANCE_PORT must be a port number, got ${JSON.stringify(rawPort)}`,
  );
const base = `http://127.0.0.1:${port}`;
const project = "ci-serve";
const dataDir = mkdtempSync(join(tmpdir(), "forge-serve-conformance-"));
const projectDir = mkdtempSync(join(tmpdir(), "forge-serve-project-"));
mkdirSync(join(projectDir, ".forge"));
writeFileSync(
  join(projectDir, ".forge", "config.yaml"),
  "schemaVersion: forge.config/1\nblocks:\n  serve:\n    source:\n      builtin: forge/serve\n",
);

const installedRoot = [
  dirname(dirname(dirname(realpathSync(forgeBin)))),
  join(dirname(forgeBin), "..", "@southbrick", "forge"),
].find((candidate) => existsSync(join(candidate, "package.json")));
if (installedRoot === undefined)
  throw new Error(
    "installed @southbrick/forge package.json not found next to FORGE_BIN",
  );

function runtimeTargets(value: unknown, typesOnly = false): string[] {
  if (typeof value === "string") return typesOnly ? [] : [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    runtimeTargets(child, typesOnly || key === "types"),
  );
}

function findString(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record[key] === "string") return record[key];
  for (const child of Object.values(record)) {
    const found = findString(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function forge(args: string[]): Record<string, unknown> {
  const result = spawnSync(forgeBin, args, {
    cwd: projectDir,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(
    result.status,
    0,
    `${args.join(" ")}: ${result.stdout} ${result.stderr}`,
  );
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

async function request(
  route: string,
  init?: {
    token?: string;
    body?: unknown;
    method?: string;
    headers?: Record<string, string>;
    project?: string;
  },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(
    `${base}/p/${init?.project ?? project}/${route}`,
    {
      method: init?.method ?? "POST",
      headers: {
        "content-type": "application/json",
        ...(init?.token === undefined
          ? {}
          : { authorization: `Bearer ${init.token}` }),
        ...(init?.headers ?? {}),
      },
      ...(init?.method === "GET"
        ? {}
        : { body: JSON.stringify(init?.body ?? {}) }),
      signal: AbortSignal.timeout(20_000),
    },
  );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

const valueOf = (reply: {
  body: Record<string, unknown>;
}): Record<string, unknown> => {
  assert.equal(reply.body.ok, true, JSON.stringify(reply.body));
  return reply.body.value as Record<string, unknown>;
};

const command = (
  token: string,
  body: Record<string, unknown>,
  projectId = project,
) => request("command", { token, body, project: projectId });

const actor = { kind: "agent", id: "agent-ci" };
const restoreTarget = "ci-serve-restored";
let restoredToken: string | undefined;
let restoredCreatedId: string | undefined;

interface WsClientLike {
  close(): void;
  send(data: string): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: { data?: unknown; code?: number }) => void,
  ): void;
}

interface WsProbeClient {
  readonly messages: string[];
  readonly opened: Promise<void>;
  readonly closed: Promise<{ readonly code: number }>;
  send(data: string): void;
  close(): void;
}

function connectWs(url: string, token: string): WsProbeClient {
  const Ctor = globalThis.WebSocket as unknown as new (
    target: string,
    options?: { headers?: Record<string, string> },
  ) => WsClientLike;
  const socket = new Ctor(url, {
    headers: { authorization: `Bearer ${token}` },
  });
  const messages: string[] = [];
  let openedSettled = false;
  let resolveOpened: () => void = () => undefined;
  let rejectOpened: (error: Error) => void = () => undefined;
  const opened = new Promise<void>((resolveOpen, rejectOpen) => {
    resolveOpened = resolveOpen;
    rejectOpened = rejectOpen;
  });
  const openedDeadline = setTimeout(() => {
    if (openedSettled) return;
    openedSettled = true;
    rejectOpened(new Error("timed out waiting for websocket open"));
  }, 10_000);
  let closedSettled = false;
  let resolveClosed: (value: { code: number }) => void = () => undefined;
  const closed = new Promise<{ code: number }>((resolveClose) => {
    resolveClosed = resolveClose;
  });
  socket.addEventListener("open", () => {
    if (openedSettled) return;
    openedSettled = true;
    clearTimeout(openedDeadline);
    resolveOpened();
  });
  socket.addEventListener("message", (event) => {
    messages.push(String(event.data));
  });
  socket.addEventListener("close", (event) => {
    if (!openedSettled) {
      openedSettled = true;
      clearTimeout(openedDeadline);
      rejectOpened(new Error("websocket closed before opening"));
    }
    if (closedSettled) return;
    closedSettled = true;
    resolveClosed({ code: event.code ?? 1006 });
  });
  socket.addEventListener("error", () => {
    if (openedSettled) return;
    openedSettled = true;
    clearTimeout(openedDeadline);
    rejectOpened(new Error("websocket error before opening"));
  });
  return {
    messages,
    opened,
    closed,
    send(data) {
      socket.send(data);
    },
    close() {
      try {
        socket.close();
      } catch {
        return;
      }
    },
  };
}

async function waitForWsClose(
  client: WsProbeClient,
): Promise<{ readonly code: number }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolveDeadline, rejectDeadline) => {
    timer = setTimeout(() => {
      rejectDeadline(new Error("timed out waiting for websocket close"));
    }, 10_000);
  });
  try {
    return await Promise.race([client.closed, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitForWsFrame(
  client: WsProbeClient,
  predicate: (frame: Record<string, unknown>) => boolean,
  label: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    for (const text of client.messages) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        predicate(parsed as Record<string, unknown>)
      )
        return parsed as Record<string, unknown>;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error(
    `timed out waiting for ${label}; messages=${JSON.stringify(client.messages)}`,
  );
}

async function waitForWsText(
  client: WsProbeClient,
  expected: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (client.messages.includes(expected)) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error(
    `timed out waiting for ${expected}; messages=${JSON.stringify(client.messages)}`,
  );
}

function upgradeStatus(
  url: string,
  headers: Record<string, string>,
): Promise<number> {
  return new Promise((resolveProbe, rejectProbe) => {
    let settled = false;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      finish();
    };
    const deadline = setTimeout(() => {
      settle(() => {
        probe.destroy();
        rejectProbe(new Error("timed out waiting for upgrade status"));
      });
    }, 10_000);
    const target = new URL(url);
    target.protocol = "http:";
    const probe = httpRequest(
      target,
      {
        method: "GET",
        headers: {
          connection: "upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
          ...headers,
        },
      },
      (response) => {
        response.resume();
        settle(() => resolveProbe(response.statusCode ?? 0));
      },
    );
    probe.on("upgrade", () => {
      settle(() => resolveProbe(101));
      probe.destroy();
    });
    probe.on("error", (error) => settle(() => rejectProbe(error)));
    probe.end();
  });
}

function refusedUpload(token: string): Promise<string> {
  return new Promise((resolveReply, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    const chunk = Buffer.alloc(64 * 1024, 0x78);
    let raw = "";
    socket.setTimeout(20_000, () => {
      socket.destroy(new Error("refused upload got no answer"));
    });
    socket.pause();
    socket.on("data", (data: Buffer) => {
      raw += data.toString();
    });
    socket.once("error", reject);
    socket.once("close", () => {
      resolveReply(raw);
    });
    socket.once("connect", () => {
      socket.write(
        `POST /p/${project}/restore HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\ncontent-length: ${33 * chunk.byteLength}\r\n\r\n`,
      );
      let sent = 0;
      const timer = setInterval(() => {
        if (sent === 33 || socket.destroyed) {
          clearInterval(timer);
          socket.resume();
          return;
        }
        sent += 1;
        socket.write(chunk);
      }, 10);
    });
  });
}

function refusedChunkedUpload(token: string): Promise<string> {
  return new Promise((resolveReply, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    const chunk = Buffer.alloc(64 * 1024, 0x78);
    const frame = Buffer.concat([
      Buffer.from(`${chunk.byteLength.toString(16)}\r\n`, "ascii"),
      chunk,
      Buffer.from("\r\n", "ascii"),
    ]);
    let raw = "";
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopTimer = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    socket.setTimeout(20_000, () => {
      stopTimer();
      socket.destroy(new Error("refused chunked upload got no answer"));
    });
    socket.pause();
    socket.on("data", (data: Buffer) => {
      raw += data.toString();
    });
    socket.once("error", (error) => {
      stopTimer();
      reject(error);
    });
    socket.once("close", () => {
      stopTimer();
      resolveReply(raw);
    });
    socket.once("connect", () => {
      socket.write(
        `POST /p/${project}/restore HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n`,
      );
      let sent = 0;
      timer = setInterval(() => {
        if (socket.destroyed) {
          stopTimer();
          return;
        }
        if (sent === 37) {
          stopTimer();
          socket.write("0\r\n\r\n");
          socket.resume();
          return;
        }
        sent += 1;
        socket.write(frame);
      }, 10);
    });
  });
}

async function disconnectDuringRefusal(
  child: ChildProcess,
  token: string,
): Promise<void> {
  const reply = await new Promise<string>((resolveReply, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    let raw = "";
    socket.setTimeout(20_000, () => {
      socket.destroy(new Error("refused upload got no answer"));
    });
    socket.on("data", (data: Buffer) => {
      raw += data.toString();
      if (raw.includes('"RESTORE_TOO_LARGE"')) socket.resetAndDestroy();
    });
    socket.once("error", reject);
    socket.once("close", () => {
      resolveReply(raw);
    });
    socket.write(
      `POST /p/${project}/restore HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\ncontent-length: ${100 * 1024 * 1024}\r\n\r\n`,
    );
  });
  assert.match(reply, /^HTTP\/1\.1 413 /);
  const health = await fetch(`${base}/healthz`, {
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(health.status, 200);
  assert.equal(child.exitCode, null, "serve exited after a client disconnect");
}

async function start(
  argv: readonly string[] = [forgeBin],
): Promise<ChildProcess> {
  const child = spawn(
    argv[0]!,
    [
      ...argv.slice(1),
      "serve",
      "start",
      "--data-dir",
      dataDir,
      "--port",
      String(port),
    ],
    {
      cwd: projectDir,
      env: { ...process.env, FORGE_SERVE_TEST_V3: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const waitForExit = (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null)
      return Promise.resolve();
    return new Promise<void>((resolveExit) => {
      child.once("exit", () => {
        resolveExit();
      });
    });
  };
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGINT");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const graceExpired = new Promise<"timeout">((resolveGrace) => {
      timer = setTimeout(() => {
        resolveGrace("timeout");
      }, 15_000);
    });
    const winner = await Promise.race([
      waitForExit().then(() => "exit" as const),
      graceExpired,
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (winner === "exit") return;
    child.kill("SIGKILL");
    await waitForExit();
  };
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) break;
    const health = await fetch(`${base}/healthz`, {
      signal: AbortSignal.timeout(2_000),
    }).catch(() => undefined);
    if (health?.status === 200) {
      (child as ChildProcess & { stopServe?: () => Promise<void> }).stopServe =
        stop;
      return child;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  await stop().catch(() => undefined);
  throw new Error(`forge serve start did not answer /healthz: ${output}`);
}

const stopOf = async (child: ChildProcess): Promise<void> => {
  const stop = (child as ChildProcess & { stopServe?: () => Promise<void> })
    .stopServe;
  assert.ok(stop !== undefined, "serve child has no stop hook");
  await stop();
};

async function main(): Promise<void> {
  assert.ok(forgeBin !== "", "FORGE_BIN must name the packed forge executable");
  const installedPkg = JSON.parse(
    readFileSync(join(installedRoot!, "package.json"), "utf8"),
  ) as { exports?: unknown };
  for (const target of runtimeTargets(installedPkg.exports))
    assert.ok(
      target.startsWith("./") && existsSync(join(installedRoot!, target)),
      `packed package is missing runtime target ${target}`,
    );
  const distPkg = JSON.parse(
    readFileSync(join(installedRoot!, "dist", "package.json"), "utf8"),
  ) as { imports?: unknown };
  for (const target of runtimeTargets(distPkg.imports))
    assert.ok(
      target.startsWith("./") &&
        existsSync(join(installedRoot!, "dist", target)),
      `packed dist package is missing runtime target ${target}`,
    );
  const init = forge(["serve", "init", "--data-dir", dataDir]);
  const adminToken = findString(init, "adminToken");
  assert.ok(adminToken !== undefined, "serve init printed no admin token");
  forge(["serve", "register", "--data-dir", dataDir, "--project", project]);
  forge([
    "serve",
    "register",
    "--data-dir",
    dataDir,
    "--project",
    restoreTarget,
  ]);
  const minted = forge([
    "serve",
    "device",
    "mint",
    "--data-dir",
    dataDir,
    "--project",
    project,
    "--device",
    "laptop",
    "--session",
    "s1",
    "--ttl-ms",
    "3600000",
  ]);
  const laptopToken = findString(minted, "token");
  assert.ok(laptopToken !== undefined, "device mint printed no token");
  let createdId: string | undefined;

  const bunForge =
    spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0
      ? ["bun", join(installedRoot!, "dist", "bin", "forge.js")]
      : [forgeBin];
  let child = await start(bunForge);
  try {
    const provisioned = await request("test-v3", {
      token: adminToken,
      body: {},
    });
    assert.equal(provisioned.status, 200, JSON.stringify(provisioned.body));
    const created = await command(laptopToken, {
      requestId: "serve-create-1",
      op: "issue.create",
      input: { title: "Serve conformance" },
      context: { actor },
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const createdResult = created.body.result as { id: string };
    assert.match(createdResult.id, /^ci-serve-\d+$/);
    createdId = createdResult.id;

    const shown = await command(laptopToken, {
      requestId: "serve-show-1",
      op: "issue.show",
      input: { id: createdResult.id },
      context: { actor },
    });
    assert.equal(shown.status, 200, JSON.stringify(shown.body));
    assert.equal(
      (shown.body.result as { title: string }).title,
      "Serve conformance",
    );

    const claimed = await request("command", {
      token: laptopToken,
      headers: { "x-forge-owner": "forged" },
      body: {
        requestId: "serve-claim-1",
        op: "issue.claim",
        input: { id: createdResult.id, ttlSeconds: 600 },
        context: { actor, session: { id: "s1" } },
      },
    });
    assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
    assert.equal((claimed.body.result as { generation: number }).generation, 1);

    const claimedShown = await command(laptopToken, {
      requestId: "serve-show-2",
      op: "issue.show",
      input: { id: createdResult.id },
      context: { actor },
    });
    assert.equal(claimedShown.status, 200, JSON.stringify(claimedShown.body));
    const lease = (
      claimedShown.body.result as {
        lease?: {
          holder?: {
            actor?: { id?: string };
            session?: { device?: string };
          };
        };
      }
    ).lease;
    assert.equal(lease?.holder?.session?.device, "laptop");
    assert.equal(lease?.holder?.actor?.id, "agent-ci");
    assert.ok(!JSON.stringify(claimedShown.body).includes("forged"));

    const holder = {
      actor,
      session: { id: "s1", device: "laptop", agent: "agent-ci", harness: "ci" },
    };
    const rawClaim = await request("claim", {
      token: laptopToken,
      body: {
        subject: "ci-raw-1",
        holder,
        ttlMs: 600_000,
        requestId: "serve-raw-1",
      },
    });
    assert.equal(rawClaim.status, 200, JSON.stringify(rawClaim.body));
    assert.equal(valueOf(rawClaim).generation, 1);
    const held = await request("holder?subject=ci-raw-1", {
      token: laptopToken,
      method: "GET",
    });
    assert.equal(held.status, 200, JSON.stringify(held.body));
    assert.equal(valueOf(held).generation, 1);
    const renewed = await request("renew", {
      token: laptopToken,
      body: {
        subject: "ci-raw-1",
        holder,
        generation: 1,
        ttlMs: 600_000,
        requestId: "serve-raw-2",
      },
    });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    const released = await request("release", {
      token: laptopToken,
      body: {
        subject: "ci-raw-1",
        holder,
        generation: valueOf(renewed).generation,
        requestId: "serve-raw-3",
      },
    });
    assert.equal(released.status, 200, JSON.stringify(released.body));
    const afterRelease = await request("holder?subject=ci-raw-1", {
      token: laptopToken,
      method: "GET",
    });
    assert.equal(afterRelease.status, 200, JSON.stringify(afterRelease.body));
    const releasedHolder = valueOf(afterRelease) as unknown as {
      releasedAt?: unknown;
    } | null;
    assert.ok(
      releasedHolder === null || typeof releasedHolder.releasedAt === "string",
      JSON.stringify(afterRelease.body),
    );

    const listed = await request("devices", {
      token: adminToken,
      method: "GET",
    });
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const tokens = valueOf(listed).tokens as { device: string }[];
    assert.ok(tokens.some((row) => row.device === "laptop"));

    const phone = valueOf(
      await request("devices", {
        token: adminToken,
        body: { device: "phone", session: "sp1", ttlMs: 3_600_000 },
      }),
    );
    const phoneToken = String(phone.token);
    const phoneId = String(phone.id);
    const revoked = await request("revoke", {
      token: adminToken,
      body: { id: phoneId },
    });
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    const afterRevoke = await command(phoneToken, {
      requestId: "serve-revoked-1",
      op: "issue.show",
      input: { id: createdResult.id },
      context: { actor },
    });
    assert.equal(afterRevoke.status, 401, JSON.stringify(afterRevoke.body));
    assert.equal(
      (afterRevoke.body.error as { code: string }).code,
      "AUTH_REVOKED",
    );
    const malformed = await command("junk", {
      requestId: "serve-bad-1",
      op: "issue.show",
      input: { id: createdResult.id },
      context: { actor },
    });
    assert.equal(malformed.status, 403, JSON.stringify(malformed.body));
    assert.equal(
      (malformed.body.error as { code: string }).code,
      "AUTH_FORBIDDEN",
    );
    const unknown = await command(`fct_${"0".repeat(16)}.${"A".repeat(43)}`, {
      requestId: "serve-unknown-1",
      op: "issue.show",
      input: { id: createdResult.id },
      context: { actor },
    });
    assert.equal(unknown.status, 401, JSON.stringify(unknown.body));
    assert.equal((unknown.body.error as { code: string }).code, "AUTH_INVALID");

    const tablet = valueOf(
      await request("devices", {
        token: adminToken,
        body: { device: "tablet", session: "st1", ttlMs: 3_600_000 },
      }),
    );
    const tabletToken = String(tablet.token);
    const tabletClaim = await request("claim", {
      token: tabletToken,
      body: {
        subject: "ci-revoke-lease-1",
        holder: {
          actor,
          session: { id: "st1", device: "tablet" },
        },
        ttlMs: 600_000,
        requestId: "serve-revoke-lease-1",
      },
    });
    assert.equal(tabletClaim.status, 200, JSON.stringify(tabletClaim.body));
    const tabletRevoked = await request("revoke", {
      token: adminToken,
      body: { id: String(tablet.id) },
    });
    assert.equal(tabletRevoked.status, 200, JSON.stringify(tabletRevoked.body));
    const releasedByRevoke = await request("holder?subject=ci-revoke-lease-1", {
      token: laptopToken,
      method: "GET",
    });
    assert.equal(
      releasedByRevoke.status,
      200,
      JSON.stringify(releasedByRevoke.body),
    );
    const releasedLease = valueOf(releasedByRevoke) as unknown as {
      releasedAt?: unknown;
    } | null;
    assert.ok(
      releasedLease === null || typeof releasedLease.releasedAt === "string",
      JSON.stringify(releasedByRevoke.body),
    );
    const tabletAfterRevoke = await command(tabletToken, {
      requestId: "serve-revoked-lease-1",
      op: "issue.show",
      input: { id: createdResult.id },
      context: { actor },
    });
    assert.equal(
      tabletAfterRevoke.status,
      401,
      JSON.stringify(tabletAfterRevoke.body),
    );

    const checkpoint = await request("test-v3/checkpoint", {
      token: adminToken,
      body: {},
    });
    assert.equal(checkpoint.status, 200, JSON.stringify(checkpoint.body));
    assert.ok(
      Number(valueOf(checkpoint).coveredHead) >= 1,
      JSON.stringify(checkpoint.body),
    );
    const presence = await request("test-v3/presence", {
      token: adminToken,
      method: "GET",
    });
    assert.equal(presence.status, 200, JSON.stringify(presence.body));
    const entries = valueOf(presence) as unknown as {
      device: string;
      session: string;
    }[];
    assert.ok(
      entries.some(
        (entry) => entry.device === "laptop" && entry.session === "s1",
      ),
      JSON.stringify(entries),
    );
    assert.ok(!entries.some((entry) => entry.device === "forged"));

    const syncUrl = `${base.replace("http:", "ws:")}/p/${project}/sync`;
    assert.equal(await upgradeStatus(syncUrl, {}), 401);
    assert.equal(
      await upgradeStatus(syncUrl, { authorization: "Bearer junk" }),
      403,
    );
    const wsClients: WsProbeClient[] = [];
    const openWs = async (token: string): Promise<WsProbeClient> => {
      const client = connectWs(syncUrl, token);
      wsClients.push(client);
      await client.opened;
      return client;
    };
    try {
      const laptopWs = await openWs(laptopToken);
      laptopWs.send("ping");
      await waitForWsText(laptopWs, "pong");
      const wsCreated = await command(laptopToken, {
        requestId: "serve-ws-create-1",
        op: "issue.create",
        input: { title: "Serve conformance ws" },
        context: { actor },
      });
      assert.equal(wsCreated.status, 200, JSON.stringify(wsCreated.body));
      const wsCreatedId = (wsCreated.body.result as { id: string }).id;
      const push = await waitForWsFrame(
        laptopWs,
        (frame) =>
          frame.type === "changed" &&
          Array.isArray(frame.issues) &&
          frame.issues.includes(wsCreatedId),
        "ws changed push",
      );
      const epoch = String(push.epoch);
      const head = push.head as number;
      assert.match(epoch, /^sha256:[0-9a-f]{64}$/);
      laptopWs.close();
      await waitForWsClose(laptopWs);
      const wsSecond = await command(laptopToken, {
        requestId: "serve-ws-create-2",
        op: "issue.create",
        input: { title: "Serve conformance ws missed" },
        context: { actor },
      });
      assert.equal(wsSecond.status, 200, JSON.stringify(wsSecond.body));
      const wsSecondId = (wsSecond.body.result as { id: string }).id;
      const reconnected = await openWs(laptopToken);
      reconnected.send(JSON.stringify({ type: "hello", epoch, head }));
      const catchup = await waitForWsFrame(
        reconnected,
        (frame) => frame.type === "changed" && (frame.head as number) > head,
        "ws hello catch-up",
      );
      assert.ok(
        (catchup.issues as string[]).includes(wsSecondId),
        JSON.stringify(catchup),
      );
      const wsPhone = valueOf(
        await request("devices", {
          token: adminToken,
          body: { device: "ws-phone", session: "wsp1", ttlMs: 3_600_000 },
        }),
      );
      const revokedWs = await openWs(String(wsPhone.token));
      revokedWs.send("ping");
      await waitForWsText(revokedWs, "pong");
      const wsRevoked = await request("revoke", {
        token: adminToken,
        body: { id: String(wsPhone.id) },
      });
      assert.equal(wsRevoked.status, 200, JSON.stringify(wsRevoked.body));
      assert.equal((await waitForWsClose(revokedWs)).code, 4401);
    } finally {
      for (const client of wsClients) client.close();
    }

    let checkpointed:
      { status: number; body: Record<string, unknown> } | undefined;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      checkpointed = await request("test-v3/checkpoint", {
        token: adminToken,
        body: {},
      });
      assert.equal(checkpointed.status, 200, JSON.stringify(checkpointed.body));
      if (valueOf(checkpointed).more !== true) break;
    }
    assert.ok(checkpointed !== undefined, "checkpoint did not run");
    assert.notEqual(
      valueOf(checkpointed).more,
      true,
      JSON.stringify(checkpointed.body),
    );
    const oversized = await refusedUpload(adminToken);
    assert.match(oversized, /^HTTP\/1\.1 413 /);
    assert.match(oversized, /"RESTORE_TOO_LARGE"/);
    const oversizedChunked = await refusedChunkedUpload(adminToken);
    assert.match(oversizedChunked, /^HTTP\/1\.1 413 /);
    assert.match(oversizedChunked, /"RESTORE_TOO_LARGE"/);
    await disconnectDuringRefusal(child, adminToken);
    const exported = await request("export", {
      token: adminToken,
      body: { projectIdentity: crypto.randomUUID() },
    });
    assert.equal(exported.status, 200, JSON.stringify(exported.body));
    const archive = valueOf(exported) as unknown as {
      manifest: Record<string, unknown>;
      pin: string;
      pages: { id: string; body: string }[];
    };
    let restored: { status: number; body: Record<string, unknown> } | undefined;
    for (const [page, member] of archive.pages.entries()) {
      restored = await request("restore", {
        token: adminToken,
        project: restoreTarget,
        body: {
          page,
          ...member,
          ...(page === 0 ? { manifest: archive.manifest } : {}),
        },
        ...(page === 0
          ? { headers: { "x-forge-manifest-digest": archive.pin } }
          : {}),
      });
      assert.equal(restored.status, 200, JSON.stringify(restored.body));
    }
    assert.ok(restored !== undefined, "restore did not run");
    const verifyTarget = async () => {
      const verified = await request("restore/verify", {
        token: adminToken,
        project: restoreTarget,
        method: "GET",
      });
      assert.equal(verified.status, 200, JSON.stringify(verified.body));
      return valueOf(verified);
    };
    const verification = await verifyTarget();
    const activationDigest = String(verification.activationDigest);
    const inactive = JSON.stringify(verification);
    const expectInactive = async () => {
      assert.strictEqual(JSON.stringify(await verifyTarget()), inactive);
    };
    const expectLifecycleRefusal = async (
      route: string,
      init: {
        token?: string;
        digest: string;
      },
      status: number,
      code: string,
    ) => {
      const refused = await request(route, {
        project: restoreTarget,
        body: { activationDigest: init.digest },
        ...(init.token === undefined ? {} : { token: init.token }),
      });
      assert.equal(refused.status, status, JSON.stringify(refused.body));
      assert.equal(
        (refused.body.error as { code: string }).code,
        code,
        JSON.stringify(refused.body),
      );
      await expectInactive();
    };
    const wrongDigest = `sha256:${"0".repeat(64)}`;
    const staleDigest = `sha256:${"1".repeat(64)}`;
    await expectLifecycleRefusal(
      "restore/promote",
      { digest: activationDigest },
      401,
      "AUTH_REQUIRED",
    );
    await expectLifecycleRefusal(
      "restore/promote",
      { token: laptopToken, digest: activationDigest },
      401,
      "AUTH_INVALID",
    );
    await expectLifecycleRefusal(
      "restore/promote",
      { token: adminToken, digest: wrongDigest },
      409,
      "INPUT_CONFLICT",
    );
    await expectLifecycleRefusal(
      "restore/promote",
      { token: adminToken, digest: staleDigest },
      409,
      "INPUT_CONFLICT",
    );
    await expectLifecycleRefusal(
      "restore/resume",
      { token: adminToken, digest: activationDigest },
      409,
      "INPUT_CONFLICT",
    );

    const promote = () =>
      request("restore/promote", {
        token: adminToken,
        project: restoreTarget,
        body: { activationDigest },
      });
    const promoted = await promote();
    assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
    assert.equal(valueOf(promoted).state, "promoted");
    const replayedPromote = await promote();
    assert.equal(
      replayedPromote.status,
      200,
      JSON.stringify(replayedPromote.body),
    );
    assert.deepStrictEqual(valueOf(replayedPromote), valueOf(promoted));
    const secondPromote = await request("restore/promote", {
      token: adminToken,
      project: restoreTarget,
      body: { activationDigest: wrongDigest },
    });
    assert.equal(secondPromote.status, 409, JSON.stringify(secondPromote.body));
    assert.equal(
      (secondPromote.body.error as { code: string }).code,
      "INPUT_CONFLICT",
    );

    for (let attempt = 0; attempt < 12; attempt += 1) {
      const targetCheckpoint = await request("test-v3/checkpoint", {
        token: adminToken,
        project: restoreTarget,
        body: {},
      });
      assert.equal(
        targetCheckpoint.status,
        200,
        JSON.stringify(targetCheckpoint.body),
      );
      if (valueOf(targetCheckpoint).more !== true) break;
    }

    const resume = () =>
      request("restore/resume", {
        token: adminToken,
        project: restoreTarget,
        body: { activationDigest },
      });
    const resumed = await resume();
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(valueOf(resumed).state, "resumed");
    const replayedResume = await resume();
    assert.equal(
      replayedResume.status,
      200,
      JSON.stringify(replayedResume.body),
    );
    assert.deepStrictEqual(valueOf(replayedResume), valueOf(resumed));

    const targetDevice = valueOf(
      await request("devices", {
        token: adminToken,
        project: restoreTarget,
        body: { device: "restored-laptop", session: "sr1", ttlMs: 3_600_000 },
      }),
    );
    restoredToken = String(targetDevice.token);
    const restoredCreate = await command(
      restoredToken,
      {
        requestId: "serve-restored-create-1",
        op: "issue.create",
        input: { title: "Serve restored resume" },
        context: { actor },
      },
      restoreTarget,
    );
    assert.equal(
      restoredCreate.status,
      200,
      JSON.stringify(restoredCreate.body),
    );
    restoredCreatedId = (restoredCreate.body.result as { id: string }).id;
  } finally {
    await stopOf(child);
  }

  assert.match(createdId ?? "", /^ci-serve-\d+$/);
  child = await start();
  try {
    await disconnectDuringRefusal(child, adminToken);
    const again = await command(laptopToken, {
      requestId: "serve-show-after-restart",
      op: "issue.show",
      input: { id: createdId },
      context: { actor },
    });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(
      (again.body.result as { title: string }).title,
      "Serve conformance",
    );
    assert.ok(restoredToken !== undefined, "restored device token missing");
    assert.ok(restoredCreatedId !== undefined, "restored issue id missing");
    const restoredShown = await command(
      restoredToken,
      {
        requestId: "serve-restored-show-after-restart",
        op: "issue.show",
        input: { id: restoredCreatedId },
        context: { actor },
      },
      restoreTarget,
    );
    assert.equal(restoredShown.status, 200, JSON.stringify(restoredShown.body));
    assert.equal(
      (restoredShown.body.result as { title: string }).title,
      "Serve restored resume",
    );
    const unknownAfterRestart = await command(
      `fct_${"1".repeat(16)}.${"B".repeat(43)}`,
      {
        requestId: "serve-unknown-2",
        op: "issue.show",
        input: { id: createdId },
        context: { actor },
      },
    );
    assert.equal(
      unknownAfterRestart.status,
      401,
      JSON.stringify(unknownAfterRestart.body),
    );
    assert.equal(
      (unknownAfterRestart.body.error as { code: string }).code,
      "AUTH_INVALID",
    );
  } finally {
    await stopOf(child);
  }
  console.log(
    "PASS serve conformance: packed forge serve command, lease, restore promotion, WebSocket sync and restart journeys",
  );
}

await main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
rmSync(dataDir, { recursive: true, force: true });
rmSync(projectDir, { recursive: true, force: true });

if (!process.exitCode) {
  const cloud = join(import.meta.dirname, "..");
  const repo = dirname(cloud);
  for (const [cwd, program, ...args] of [
    [repo, "bun", "install", "--frozen-lockfile"],
    [repo, "bun", "run", "gen"],
    [cloud, "bun", "install", "--frozen-lockfile"],
    [cloud, "node", "../test/serve/home-start.conformance.ts"],
  ] as const) {
    const result = spawnSync(program, args, {
      cwd,
      stdio: "inherit",
      timeout: 240_000,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    });
    assert.equal(result.status, 0, "packed Home start conformance failed");
  }
}
