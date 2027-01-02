import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createV3Host,
  handleDeviceRequest,
  issueDeviceTicket,
} from "../../cloud/src/serve-bridge.ts";
import { isPrivateOriginHost } from "../../src/adapters/http/origin.ts";
import {
  PROJECT_CREDENTIAL_FILE,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import { cloudCredentialStoreFor } from "../../src/assembly/cloud-credential-store.ts";
import {
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import {
  enroll,
  parseTicket,
  type EnrollDeps,
} from "../../src/assembly/mesh-enroll.ts";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";
import { openDatabaseAt } from "../../src/assembly/serve/commands.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { McpCandidate } from "../../src/contract/mcp.ts";
import type { OperationDeclaration } from "../../src/generated/types.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { ProjectStore } from "../../src/serve/project-store.ts";
import { Registry } from "../../src/serve/registry.ts";
import { createServeServer } from "../../src/serve/server.ts";
import serveManifest from "../../src/blocks/serve/forge.block.json" with { type: "json" };
import ticketInputSchema from "../../src/blocks/serve/schemas/device-ticket-input.json" with { type: "json" };
import { freePort } from "../serve/support.ts";

setDefaultTimeout(30_000);

type Db = SqlDatabase & { close(): void };
const project = "proj";
const noHandles = {
  kind: "unavailable" as const,
  reason: "test",
  remedy: "test",
};
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const tempDir = (prefix = "mesh-enroll-") => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const stdinOf = (text: string, isTTY = false) => ({
  isTTY,
  async *[Symbol.asyncIterator]() {
    await Promise.resolve();
    yield Buffer.from(text, "utf8");
  },
});

const encodeTicket = (payload: Record<string, unknown>) =>
  `fjt1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;

const fakeToken = (id = "0123456789abcdef") =>
  `fct_${id}.${randomBytes(32).toString("base64url")}`;

const catchFailure = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error;
    throw error;
  }
  throw new Error("Expected a ForgeFailure");
};

const noSecretsIn = (text: string, values: readonly string[]) => {
  for (const value of values) expect(text).not.toContain(value);
};

async function startServe(selected = project) {
  const dataDir = tempDir("mesh-enroll-serve-");
  const metaPath = join(dataDir, "serve-meta.sqlite");
  writeFileSync(metaPath, "");
  const metaDb = await openDatabaseAt(metaPath);
  cleanup.push(() => metaDb.close());
  const registry = new Registry(metaDb);
  registry.init();
  const projPath = join(dataDir, `${selected}.sqlite`);
  writeFileSync(projPath, "");
  registry.register(selected, projPath, Date.now());
  const host = createV3Host();
  const stores = new ProjectStore(
    registry,
    dataDir,
    async (path) => openDatabaseAt(path),
    (db) => {
      (db as Db).close();
    },
  );
  const server = createServeServer({
    registry,
    projects: stores,
    handler: host.handler,
    tokens: host.tokens,
    deviceRequests: {
      project: selected,
      isPrivateOriginHost,
      handle: handleDeviceRequest,
    },
  });
  const port = await freePort();
  await server.listen(port, "127.0.0.1");
  cleanup.push(async () => {
    await server.close();
    await host.close();
  });
  const origin = `http://127.0.0.1:${port}`;
  const openProject = () => stores.open(selected);
  const issue = async (device = "vm-new", ttlMs?: number, now = Date.now()) => {
    const { db, seal } = await openProject();
    const raw = issueDeviceTicket(
      db,
      seal,
      selected,
      { device, ...(ttlMs === undefined ? {} : { ttlMs }) },
      now,
    );
    const ticket = encodeTicket({
      v: 1,
      origin,
      project: selected,
      id: raw.id,
      secret: raw.secret,
    });
    return { ...raw, ticket };
  };
  return { origin, issue, openProject };
}

async function startMock(handler: RequestListener, selected = project) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const id = randomBytes(32).toString("base64url");
  const secret = randomBytes(32).toString("base64url");
  const ticket = encodeTicket({ v: 1, origin, project: selected, id, secret });
  return { origin, id, secret, ticket };
}

const makeDeps = (
  _deviceRoot: string,
  ticket: string,
  extra: Partial<EnrollDeps> = {},
): EnrollDeps => ({
  stdin: stdinOf(ticket),
  handles: noHandles,
  ...extra,
});

const readProjectCreds = (deviceRoot: string) => {
  const file = join(deviceRoot, "cloud", PROJECT_CREDENTIAL_FILE);
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as {
        schema: 1;
        entries: Record<string, Record<string, unknown>>;
      })
    : undefined;
};

test("full join from empty device saves key, name, role and lease without leaking ticket", async () => {
  const srv = await startServe();
  const issued = await srv.issue("vm-fresh");
  const deviceRoot = tempDir("mesh-enroll-empty-");
  const result = await enroll(
    { root: deviceRoot, deviceRoot },
    undefined,
    makeDeps(deviceRoot, `${issued.ticket}\n`),
  );
  expect(result).toEqual({
    origin: srv.origin,
    project,
    device: "vm-fresh",
    role: "worker",
    expiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) as string,
  });
  const key = meshIdentity(deviceRoot).read();
  expect(key).toBeDefined();
  const config = readMeshNodeConfig(deviceRoot);
  expect(config.nodeId).toBe("vm-fresh");
  expect(config.role).toBe("worker");
  const creds = readProjectCreds(deviceRoot);
  const entry = creds?.entries[`${srv.origin}|${project}`];
  expect(entry).toMatchObject({
    origin: srv.origin,
    project,
    device: "vm-fresh",
    session: "main",
    expiresAt: result.expiresAt,
  });
  const serialized = JSON.stringify(result);
  noSecretsIn(serialized, [
    issued.ticket,
    issued.secret,
    issued.id,
    String(entry?.token),
    key!.publicKeyPem(),
  ]);
});

test("join keeps existing key, name, role and other project logins", async () => {
  const srv = await startServe();
  const deviceRoot = tempDir("mesh-enroll-existing-");
  const existingKey = await meshIdentity(deviceRoot).acquire();
  const existingKeyText = readFileSync(
    join(deviceRoot, "mesh", "node-key.pem"),
    "utf8",
  );
  writeMeshNodeConfig(deviceRoot, {
    v: 1,
    enabled: false,
    role: "hub",
    nodeId: "existing-vm",
    peers: [],
  });
  const store = cloudCredentialStoreFor(openCloudFiles({ deviceRoot }), {
    root: deviceRoot,
    home: deviceRoot,
    env: { FORGE_DEVICE_ROOT: deviceRoot },
    handles: noHandles,
  });
  const siblingToken = fakeToken("aaaaaaaaaaaaaaaa");
  const otherOriginToken = fakeToken("bbbbbbbbbbbbbbbb");
  const future = new Date(Date.now() + 86_400_000).toISOString();
  await store.saveProjects(
    srv.origin,
    [
      {
        project: "sibling",
        id: "aaaaaaaaaaaaaaaa",
        token: siblingToken,
        device: "existing-vm",
        expiresAt: future,
      },
    ],
    true,
  );
  await store.saveProjects(
    "https://other.example",
    [
      {
        project: "remote-other",
        id: "bbbbbbbbbbbbbbbb",
        token: otherOriginToken,
        device: "existing-vm",
        expiresAt: future,
      },
    ],
    true,
  );
  const issued = await srv.issue("vm-from-ticket");
  const result = await enroll(
    { root: deviceRoot, deviceRoot },
    undefined,
    makeDeps(deviceRoot, issued.ticket),
  );
  expect(result.role).toBe("hub");
  expect(result.device).toBe("vm-from-ticket");
  expect(readFileSync(join(deviceRoot, "mesh", "node-key.pem"), "utf8")).toBe(
    existingKeyText,
  );
  expect(meshIdentity(deviceRoot).read()?.publicKeyPem()).toBe(
    existingKey.publicKeyPem(),
  );
  expect(readMeshNodeConfig(deviceRoot)).toMatchObject({
    nodeId: "existing-vm",
    role: "hub",
  });
  const creds = readProjectCreds(deviceRoot);
  expect(creds?.entries[`${srv.origin}|sibling`]?.token).toBe(siblingToken);
  expect(creds?.entries["https://other.example|remote-other"]?.token).toBe(
    otherOriginToken,
  );
  expect(creds?.entries[`${srv.origin}|${project}`]).toMatchObject({
    origin: srv.origin,
    project,
    device: "vm-from-ticket",
  });
});

test("refused, expired and used tickets write nothing and preserve a working login", async () => {
  const srv = await startServe();
  const emptyRoot = tempDir("mesh-enroll-refused-");
  const badSecret = encodeTicket({
    v: 1,
    origin: srv.origin,
    project,
    id: randomBytes(32).toString("base64url"),
    secret: randomBytes(32).toString("base64url"),
  });
  const refusedErr = await catchFailure(() =>
    enroll(
      { root: emptyRoot, deviceRoot: emptyRoot },
      undefined,
      makeDeps(emptyRoot, badSecret),
    ),
  );
  expect(refusedErr.error.code).toBe("AUTH_INVALID");
  noSecretsIn(JSON.stringify(refusedErr.error), [badSecret]);
  expect(existsSync(join(emptyRoot, "mesh"))).toBe(false);
  expect(existsSync(join(emptyRoot, "mesh-node.json"))).toBe(false);
  expect(existsSync(join(emptyRoot, "cloud"))).toBe(false);

  const expired = await srv.issue("vm-expired", 1000, Date.now() - 60_000);
  const expiredErr = await catchFailure(() =>
    enroll(
      { root: emptyRoot, deviceRoot: emptyRoot },
      undefined,
      makeDeps(emptyRoot, expired.ticket),
    ),
  );
  expect(expiredErr.error.code).toBe("AUTH_INVALID");
  noSecretsIn(JSON.stringify(expiredErr.error), [
    expired.ticket,
    expired.secret,
  ]);
  expect(existsSync(join(emptyRoot, "mesh"))).toBe(false);
  expect(existsSync(join(emptyRoot, "cloud"))).toBe(false);

  const activeRoot = tempDir("mesh-enroll-used-");
  const live = await srv.issue("vm-live");
  await enroll(
    { root: activeRoot, deviceRoot: activeRoot },
    undefined,
    makeDeps(activeRoot, live.ticket),
  );
  const credsBefore = readFileSync(
    join(activeRoot, "cloud", PROJECT_CREDENTIAL_FILE),
    "utf8",
  );
  const cfgBefore = readFileSync(join(activeRoot, "mesh-node.json"), "utf8");
  const usedErr = await catchFailure(() =>
    enroll(
      { root: activeRoot, deviceRoot: activeRoot },
      undefined,
      makeDeps(activeRoot, live.ticket),
    ),
  );
  expect(usedErr.error.code).toBe("AUTH_INVALID");
  noSecretsIn(JSON.stringify(usedErr.error), [live.ticket, live.secret]);
  expect(
    readFileSync(join(activeRoot, "cloud", PROJECT_CREDENTIAL_FILE), "utf8"),
  ).toBe(credsBefore);
  expect(readFileSync(join(activeRoot, "mesh-node.json"), "utf8")).toBe(
    cfgBefore,
  );
});

test("redirect, slow server, oversized and malformed answers write nothing and leak no ticket", async () => {
  const now = Date.now();
  const cases: {
    name: string;
    handler: RequestListener;
    timeoutMs?: number;
    match: RegExp;
  }[] = [
    {
      name: "redirect",
      handler: (_req, res) => {
        res.writeHead(302, { location: "https://example.invalid/redeem" });
        res.end();
      },
      match: /redirect/i,
    },
    {
      name: "slow",
      handler: (_req, res) => {
        const timer = setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
        }, 500);
        res.on("close", () => clearTimeout(timer));
      },
      timeoutMs: 80,
      match: /timed out/i,
    },
    {
      name: "oversized",
      handler: (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ padding: "x".repeat(9000) }));
      },
      match: /oversized/i,
    },
    {
      name: "malformed json",
      handler: (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{not-json");
      },
      match: /malformed/i,
    },
    {
      name: "mismatched token id",
      handler: (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            token: fakeToken("1111111111111111"),
            id: "2222222222222222",
            device: "vm-bad",
            session: "main",
            expiresAt: now + 86_400_000,
          }),
        );
      },
      match: /malformed/i,
    },
  ];
  for (const item of cases) {
    const mock = await startMock(item.handler);
    const deviceRoot = tempDir("mesh-enroll-fault-");
    const err = await catchFailure(() =>
      enroll(
        { root: deviceRoot, deviceRoot },
        undefined,
        makeDeps(deviceRoot, mock.ticket, {
          ...(item.timeoutMs === undefined
            ? {}
            : { timeoutMs: item.timeoutMs }),
        }),
      ),
    );
    expect(err.error.code, item.name).toBe("UNAVAILABLE");
    expect(err.error.message, item.name).toMatch(item.match);
    if (item.name === "redirect")
      expect(err.error.message, item.name).not.toContain(
        "The ticket may already be used.",
      );
    else {
      expect(err.error.message, item.name).toContain(
        "The ticket may already be used.",
      );
      expect(err.error.message, item.name).toContain(
        "forge serve device list --data-dir <dir> --project 'proj'",
      );
      expect(err.error.message, item.name).toContain(
        "forge serve device revoke --data-dir <dir> --project 'proj' --id <device-id>",
      );
    }
    noSecretsIn(JSON.stringify(err.error), [mock.ticket, mock.secret, mock.id]);
    expect(existsSync(join(deviceRoot, "mesh")), item.name).toBe(false);
    expect(existsSync(join(deviceRoot, "mesh-node.json")), item.name).toBe(
      false,
    );
    expect(existsSync(join(deviceRoot, "cloud")), item.name).toBe(false);
  }
  const dropProject = "acme-prod";
  const dropped = await startMock((_req, res) => {
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": "500",
    });
    res.write('{"token":"partial');
    res.destroy();
  }, dropProject);
  const dropRoot = tempDir("mesh-enroll-drop-");
  const dropErr = await catchFailure(() =>
    enroll(
      { root: dropRoot, deviceRoot: dropRoot },
      undefined,
      makeDeps(dropRoot, dropped.ticket),
    ),
  );
  expect(dropErr.error.code).toBe("UNAVAILABLE");
  expect(dropErr.error.message).toContain("Nothing was written.");
  expect(dropErr.error.message).toContain("The ticket may already be used.");
  expect(dropErr.error.message).toContain(
    "forge serve device list --data-dir <dir> --project 'acme-prod'",
  );
  expect(dropErr.error.message).toContain(
    "forge serve device revoke --data-dir <dir> --project 'acme-prod' --id <device-id>",
  );
  noSecretsIn(JSON.stringify(dropErr.error), [
    dropped.ticket,
    dropped.secret,
    dropped.id,
  ]);
});

test("write failures after acceptance report exact disk state and repair commands", async () => {
  const srv = await startServe();
  const cases: {
    step: "key" | "config" | "lease";
    expectKey: boolean;
    expectConfig: boolean;
    message: RegExp;
    repair: RegExp;
  }[] = [
    {
      step: "key",
      expectKey: false,
      expectConfig: false,
      message: /Nothing was saved/,
      repair: /forge serve device revoke/,
    },
    {
      step: "config",
      expectKey: true,
      expectConfig: false,
      message:
        /mesh\/node-key\.pem created; cloud\/project-credentials\.json not updated/,
      repair: /forge mesh key --name vm-fail/,
    },
    {
      step: "lease",
      expectKey: true,
      expectConfig: true,
      message:
        /mesh\/node-key\.pem created; mesh-node\.json updated.*cloud\/project-credentials\.json not updated/,
      repair: /forge serve device revoke.*remove mesh\/node-key\.pem/s,
    },
  ];
  for (const item of cases) {
    const issued = await srv.issue("vm-fail");
    const deviceRoot = tempDir(`mesh-enroll-fail-${item.step}-`);
    const err = await catchFailure(() =>
      enroll(
        { root: deviceRoot, deviceRoot },
        undefined,
        makeDeps(deviceRoot, issued.ticket, {
          beforeWrite: (step) => {
            if (step === item.step) throw new Error("disk full");
          },
        }),
      ),
    );
    expect(err.error.code, item.step).toBe("UNAVAILABLE");
    expect(err.error.message, item.step).toMatch(item.message);
    expect(err.error.message, item.step).toContain(
      "Fix the folder's permissions or free disk space before trying again.",
    );
    expect(err.error.repair ?? "", item.step).toMatch(item.repair);
    expect(err.error.repair ?? "", item.step).toContain("--project 'proj'");
    expect(err.error.repair ?? "", item.step).not.toContain(
      "--project <project>",
    );
    noSecretsIn(JSON.stringify(err.error), [issued.ticket, issued.secret]);
    expect(
      existsSync(join(deviceRoot, "mesh", "node-key.pem")),
      item.step,
    ).toBe(item.expectKey);
    expect(existsSync(join(deviceRoot, "mesh-node.json")), item.step).toBe(
      item.expectConfig,
    );
    expect(readProjectCreds(deviceRoot), item.step).toBeUndefined();
  }
});

test("write failure repair omits kept key and kept mesh config", async () => {
  const srv = await startServe();
  const keptKeyRoot = tempDir("mesh-enroll-kept-key-");
  await meshIdentity(keptKeyRoot).acquire();
  const keptKeyTicket = await srv.issue("vm-kept-key");
  const configErr = await catchFailure(() =>
    enroll(
      { root: keptKeyRoot, deviceRoot: keptKeyRoot },
      undefined,
      makeDeps(keptKeyRoot, keptKeyTicket.ticket, {
        beforeWrite: (step) => {
          if (step === "config") throw new Error("disk full");
        },
      }),
    ),
  );
  expect(configErr.error.message).toContain("mesh/node-key.pem kept");
  expect(configErr.error.repair ?? "").toContain(
    "forge mesh key --name vm-kept-key",
  );
  expect(configErr.error.repair ?? "").not.toContain(
    "remove mesh/node-key.pem",
  );

  const keptCfgRoot = tempDir("mesh-enroll-kept-cfg-");
  writeMeshNodeConfig(keptCfgRoot, {
    v: 1,
    enabled: false,
    role: "hub",
    nodeId: "existing-vm",
    peers: [],
  });
  const keptCfgTicket = await srv.issue("vm-kept-cfg");
  const leaseErr = await catchFailure(() =>
    enroll(
      { root: keptCfgRoot, deviceRoot: keptCfgRoot },
      undefined,
      makeDeps(keptCfgRoot, keptCfgTicket.ticket, {
        beforeWrite: (step) => {
          if (step === "lease") throw new Error("disk full");
        },
      }),
    ),
  );
  expect(leaseErr.error.message).toContain("mesh-node.json kept");
  expect(leaseErr.error.repair ?? "").toContain(
    "Undo: remove mesh/node-key.pem.",
  );
  expect(leaseErr.error.repair ?? "").not.toContain("added name/role");
});

test("lease ForgeFailure keeps its own message and repair while scrubbing secrets", async () => {
  const srv = await startServe();
  const issued = await srv.issue("vm-keychain");
  const deviceRoot = tempDir("mesh-enroll-keychain-");
  let issuedToken = "";
  const err = await catchFailure(() =>
    enroll(
      { root: deviceRoot, deviceRoot },
      undefined,
      makeDeps(deviceRoot, issued.ticket, {
        fetch: Object.assign(
          async (...request: Parameters<typeof fetch>) => {
            const response = await fetch(...request);
            const body = (await response.clone().json()) as { token?: string };
            issuedToken = body.token ?? "";
            return response;
          },
          { preconnect: fetch.preconnect },
        ),
        beforeWrite: (step) => {
          if (step !== "lease") return;
          const savedKey = meshIdentity(deviceRoot).read()!;
          const privPem = savedKey.privateKey
            .export({ format: "pem", type: "pkcs8" })
            .toString()
            .trim();
          throw new ForgeFailure({
            code: "UNAVAILABLE",
            message: `Keychain is locked while saving ${issuedToken} and ${issued.ticket}`,
            repair: `Unlock the keychain before retrying ${privPem} ${savedKey.publicKeyPem()}`,
            retry: "never",
          });
        },
      }),
    ),
  );
  const savedKey = meshIdentity(deviceRoot).read()!;
  const privPem = savedKey.privateKey
    .export({ format: "pem", type: "pkcs8" })
    .toString()
    .trim();
  const pubPem = savedKey.publicKeyPem();
  expect(issuedToken).not.toBe("");
  expect(err.error.code).toBe("UNAVAILABLE");
  expect(err.error.message).toContain("Keychain is locked while saving");
  expect(err.error.message).not.toContain(
    "Fix the folder's permissions or free disk space",
  );
  expect(err.error.repair ?? "").toContain(
    "Unlock the keychain before retrying",
  );
  expect(err.error.repair ?? "").toContain("forge serve device revoke");
  expect(err.error.repair ?? "").toContain("Undo: remove mesh/node-key.pem.");
  noSecretsIn(JSON.stringify(err.error), [
    issued.ticket,
    issued.secret,
    issued.id,
    issuedToken,
    pubPem,
    privPem,
  ]);
});

test("rejects tty stdin, oversized tickets and malformed tickets before contacting server", async () => {
  const deviceRoot = tempDir("mesh-enroll-input-");
  const ttyErr = await catchFailure(() =>
    enroll(
      { root: deviceRoot, deviceRoot },
      undefined,
      makeDeps(deviceRoot, "", { stdin: stdinOf("", true) }),
    ),
  );
  expect(ttyErr.error.code).toBe("INPUT_INVALID");
  expect(ttyErr.error.message).toContain("printf");

  const huge = "x".repeat(4097);
  const sizeErr = await catchFailure(() =>
    enroll(
      { root: deviceRoot, deviceRoot },
      undefined,
      makeDeps(deviceRoot, huge),
    ),
  );
  expect(sizeErr.error.code).toBe("INPUT_INVALID");
  expect(sizeErr.error.message).toContain("4096");

  const validId = randomBytes(32).toString("base64url");
  const validSecret = randomBytes(32).toString("base64url");
  const badTickets = [
    "not-a-ticket",
    encodeTicket({
      v: 2,
      origin: "http://127.0.0.1:8787",
      project,
      id: validId,
      secret: validSecret,
    }),
    encodeTicket({
      v: 1,
      origin: "http://example.com",
      project,
      id: validId,
      secret: validSecret,
    }),
    encodeTicket({
      v: 1,
      origin: "http://127.0.0.1:8787/path",
      project,
      id: validId,
      secret: validSecret,
    }),
    encodeTicket({
      v: 1,
      origin: "http://127.0.0.1:8787",
      project: "bad/proj",
      id: validId,
      secret: validSecret,
    }),
    encodeTicket({
      v: 1,
      origin: "http://127.0.0.1:8787",
      project,
      id: "short",
      secret: validSecret,
    }),
    encodeTicket({
      v: 1,
      origin: "http://127.0.0.1:8787",
      project,
      id: validId,
      secret: validSecret,
      extra: 1,
    }),
  ];
  for (const bad of badTickets) {
    let thrown: unknown;
    try {
      parseTicket(bad);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ForgeFailure);
    noSecretsIn(JSON.stringify((thrown as ForgeFailure).error), [
      bad,
      validSecret,
      validId,
    ]);
  }
  const hash = createHash("sha256").update(validSecret).digest("hex");
  expect(hash).toHaveLength(64);
  expect(existsSync(join(deviceRoot, "mesh"))).toBe(false);
});

test("serve.device-ticket refuses unattended execution", async () => {
  const { foreground } = await import("../../src/assembly/serve/commands.ts");
  const handler = foreground.get("serve.device-ticket");
  if (!handler) throw new Error("Missing serve.device-ticket handler");
  const dataDir = tempDir("mesh-enroll-serve-tty-");
  writeFileSync(join(dataDir, "placeholder"), "");
  const declaration = (
    serveManifest.operations as unknown as Record<string, OperationDeclaration>
  )["serve.device-ticket"]!;
  const target: McpCandidate = {
    op: "serve.device-ticket",
    admitted: true,
    declaration,
    docs: { title: "ticket", summary: "ticket" },
    inputSchema: ticketInputSchema,
  };
  const err = await catchFailure(() =>
    handler(
      {
        schemaVersion: "forge.invocation/1",
        requestId: "ticket-1",
        op: "serve.device-ticket",
        input: {
          dataDir,
          project,
          origin: "http://127.0.0.1:8787",
          device: "vm-1",
        },
        caller: "human",
        context: {},
      },
      target,
      {
        root: dataDir,
        stateRoot: dataDir,
        manifestRoot: dataDir,
        deviceRoot: dataDir,
      },
    ),
  );
  expect(err.error.code).toBe("HUMAN_REQUIRED");
});
