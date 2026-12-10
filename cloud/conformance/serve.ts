import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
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
  join(dirname(forgeBin), "..", "forge-workflow"),
].find((candidate) => existsSync(join(candidate, "package.json")));
if (installedRoot === undefined)
  throw new Error(
    "installed forge-workflow package.json not found next to FORGE_BIN",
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
  },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/p/${project}/${route}`, {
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
  });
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

const command = (token: string, body: Record<string, unknown>) =>
  request("command", { token, body });

const actor = { kind: "agent", id: "agent-ci" };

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
  } finally {
    await stopOf(child);
  }

  assert.match(createdId ?? "", /^ci-serve-\d+$/);
  child = await start();
  try {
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
    "PASS serve conformance: packed forge serve command, lease and restart journeys",
  );
}

await main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
rmSync(dataDir, { recursive: true, force: true });
rmSync(projectDir, { recursive: true, force: true });
