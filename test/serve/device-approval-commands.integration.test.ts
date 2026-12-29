import { expect, spyOn, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { approve } from "../../cloud/src/serve-approvals.ts";
import { prepareServeToken } from "../../cloud/src/serve-bridge.ts";
import {
  deviceLoginMessage,
  redeemDevice,
  requestDevice,
} from "../../cloud/src/serve-device-requests.ts";
import manifest from "../../src/blocks/serve/forge.block.json" with { type: "json" };
import type { McpCandidate } from "../../src/contract/mcp.ts";
import type { SchemaObject } from "../../src/contract/schema.ts";
import type {
  OperationDeclaration,
  ResultEnvelope,
} from "../../src/generated/types.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { withoutAgentEnv } from "../support/agent-env.ts";
import { freePort } from "./support.ts";

const built = (path: string) =>
  new URL(`../../dist/src/${path}`, import.meta.url).href;
const { foreground, openDatabaseAt } = (await import(
  built("assembly/serve/commands.js")
)) as typeof import("../../src/assembly/serve/commands.ts");
const { createAssembly, localCall } = (await import(
  built("assembly/index.js")
)) as typeof import("../../src/assembly/index.ts");
const { createMcpHandlers } = (await import(
  built("surface/mcp.js")
)) as typeof import("../../src/surface/mcp.ts");
const { dispatch } = (await import(
  built("surface/dispatch.js")
)) as typeof import("../../src/surface/dispatch.ts");

type Shown = Record<string, unknown> & { id: string; fingerprint: string };
type Db = SqlDatabase & { close(): void };

const project = "proj";
const minute = 60_000;
const labels = {
  device: "phone",
  name: "My phone",
  requester: "owner",
  session: "s1",
  agent: "agent-1",
  harness: "cli",
  ttlMs: 60 * minute,
};
const listAgain = {
  ok: false,
  error: {
    code: "INPUT_INVALID",
    message:
      "No waiting device request has this id. List the device requests again.",
  },
};

const blockDir = resolve(import.meta.dirname, "../../src/blocks/serve");
const targetFor = (op: string): McpCandidate => {
  const declaration = (
    manifest.operations as unknown as Record<string, OperationDeclaration>
  )[op]!;
  return {
    op,
    admitted: true,
    declaration,
    docs: { title: op, summary: op },
    inputSchema: JSON.parse(
      readFileSync(join(blockDir, declaration.input), "utf8"),
    ) as SchemaObject,
  };
};
const invoke = async (
  op: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ResultEnvelope> => {
  const handler = foreground.get(op);
  if (!handler) throw new Error(`No handler for ${op}`);
  try {
    return await handler(
      {
        schemaVersion: "forge.invocation/1",
        requestId: op,
        op,
        input,
        caller: "human",
        context: {},
      },
      targetFor(op),
      { root: "", stateRoot: "", manifestRoot: "", deviceRoot: "" },
      signal,
    );
  } catch (error) {
    const refusal = (error as { error?: unknown }).error;
    if (refusal === undefined) throw error;
    return {
      ok: false,
      op,
      status: "FAIL",
      error: refusal,
      warnings: [],
    } as unknown as ResultEnvelope;
  }
};

function server() {
  const root = mkdtempSync(join(tmpdir(), "forge-device-approval-"));
  const dataDir = join(root, "data");
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: { serve: { source: { builtin: "forge/serve" } } },
    }),
  );
  const cli = (...args: string[]) =>
    spawnCapture(
      "node",
      [resolve(import.meta.dirname, "../../dist/bin/forge.js"), ...args],
      {
        cwd: root,
        env: {
          ...process.env,
          HOME: join(root, "home"),
          USERPROFILE: join(root, "home"),
          FORGE_HOME: join(root, "home"),
          FORGE_DEVICE_ROOT: join(root, "device"),
          FORGE_DAEMON: "0",
        },
        timeout: 15_000,
      },
    );
  const device = (verb: string, args: Record<string, unknown>, on = project) =>
    invoke(`serve.device-${verb}`, { dataDir, project: on, ...args });
  const list = async () => {
    const reply = await device("requests", {});
    expect(reply).toMatchObject({ ok: true, warnings: [] });
    return (reply.result as { requests: Shown[] }).requests;
  };
  const store = async <T>(
    body: (db: Db, seal: string) => T | Promise<T>,
  ): Promise<T> => {
    const meta = await openDatabaseAt(join(dataDir, "serve-meta.sqlite"));
    const db = await openDatabaseAt(join(dataDir, `${project}.sqlite`));
    try {
      const row = meta.get("SELECT seal FROM serve_seals WHERE project_id=?", [
        project,
      ]);
      return await body(db, String(row?.seal));
    } finally {
      db.close();
      meta.close();
    }
  };
  const ask = async (extra: object = {}, now = Date.now()) => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const key = String(publicKey.export({ format: "jwk" }).x);
    const { id } = await store((db, seal) =>
      requestDevice(
        db,
        seal,
        project,
        { publicKey: key, ...labels, ...extra },
        now,
      ),
    );
    const signature = sign(
      null,
      deviceLoginMessage(project, id, key),
      privateKey,
    ).toString("base64url");
    const redeem = () =>
      store((db, seal) =>
        redeemDevice(
          db,
          seal,
          project,
          { id, publicKey: key, signature },
          Date.now(),
          () => prepareServeToken(db, seal),
        ),
      );
    return {
      id,
      redeem,
      fingerprint: createHash("sha256")
        .update(Buffer.from(key, "base64url"))
        .digest("hex"),
    };
  };
  const saved = () =>
    store((db) => db.all("SELECT data,signature FROM serve_approvals"));
  return {
    root,
    dataDir,
    cli,
    device,
    list,
    store,
    ask,
    saved,
  };
}

const check = (
  title: string,
  body: (forge: ReturnType<typeof server>) => Promise<void>,
) =>
  test(
    title,
    () =>
      withoutAgentEnv(async () => {
        const forge = server();
        try {
          expect(
            await invoke("serve.init", { dataDir: forge.dataDir }),
          ).toMatchObject({ ok: true });
          for (const name of [project, "other"])
            expect(
              await invoke("serve.register", {
                dataDir: forge.dataDir,
                project: name,
              }),
            ).toMatchObject({ ok: true });
          expect(
            await forge.device("mint", {
              device: "first",
              session: "first",
              ttlMs: minute,
            }),
          ).toMatchObject({ ok: true });
          await body(forge);
        } finally {
          rmSync(forge.root, { recursive: true, force: true });
        }
      }),
    30_000,
  );

const indexRebuiltByAnyReader = "-shm";
const files = (dir: string) =>
  readdirSync(dir)
    .filter((name) => !name.endsWith(indexRebuiltByAnyReader))
    .sort()
    .map((name) => [
      name,
      statSync(join(dir, name)).mtimeMs,
      readFileSync(join(dir, name)).toString("base64"),
    ]);

check(
  "a request is listed, approved, redeemed, used and revoked while the server runs",
  async (forge) => {
    const port = await freePort();
    const stop = new AbortController();
    const running = invoke(
      "serve.start",
      { dataDir: forge.dataDir, port },
      stop.signal,
    );
    const url = `http://127.0.0.1:${port}`;
    const status = (path: string, init: RequestInit = {}) =>
      fetch(url + path, { ...init, signal: AbortSignal.timeout(5_000) }).then(
        (response) => response.status,
        () => 0,
      );
    const use = (token: string) =>
      status("/p/proj/command", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          requestId: "create-1",
          op: "issue.create",
          input: { title: "From the approved device" },
          context: { actor: { kind: "agent", id: "agent-1" } },
        }),
      });
    try {
      for (let i = 0; i < 60 && (await status("/healthz")) !== 200; i++)
        await Bun.sleep(100);
      expect(await status("/healthz")).toBe(200);
      const { id, redeem } = await forge.ask();
      const requests = await forge.list();
      expect(requests).toEqual([
        {
          ...labels,
          id,
          project,
          fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) as string,
          expiresAt: expect.any(Number) as number,
        },
      ]);
      const { fingerprint } = requests[0]!;
      expect(await forge.device("approve", { id, fingerprint })).toMatchObject({
        ok: true,
        result: requests[0],
      });
      expect(await forge.list()).toEqual([]);
      const issued = await redeem();
      expect(await use(issued.token)).toBe(200);
      expect(
        await forge.device("revoke", { id: String(issued.id) }),
      ).toMatchObject({ ok: true });
      expect(await use(issued.token)).toBe(401);
    } finally {
      stop.abort();
      await running;
    }
  },
);

check("a denied request can't be redeemed", async (forge) => {
  const { id, redeem } = await forge.ask();
  const [request] = await forge.list();
  expect(await forge.device("deny", { id })).toMatchObject({
    ok: true,
    result: request,
  });
  expect(await forge.list()).toEqual([]);
  let refused: unknown;
  await redeem().catch((error: unknown) => (refused = error));
  expect(refused).toMatchObject({ error: { code: "INPUT_INVALID" } });
});

check(
  "approval needs the stored fingerprint of that same request",
  async (forge) => {
    const { id } = await forge.ask();
    const other = await forge.ask();
    const requests = await forge.list();
    const fingerprintOf = (wanted: string) =>
      requests.find((request) => request.id === wanted)!.fingerprint;
    const before = await forge.saved();
    for (const fingerprint of [
      fingerprintOf(other.id),
      `${fingerprintOf(id)} `,
      fingerprintOf(id).slice(0, 16),
    ])
      expect(await forge.device("approve", { id, fingerprint })).toMatchObject({
        ok: false,
        error: {
          code: "INPUT_INVALID",
          message:
            "The fingerprint does not match this device request. Nothing was approved.",
        },
      });
    expect(await forge.device("approve", { id })).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
    expect(await forge.saved()).toEqual(before);
    expect(
      await forge.device("approve", { id, fingerprint: fingerprintOf(id) }),
    ).toMatchObject({ ok: true });
    expect((await forge.list()).map((request) => request.id)).toEqual([
      other.id,
    ]);
  },
);

check(
  "unknown, expired, decided and other-project ids get one identical refusal",
  async (forge) => {
    const expired = await forge.ask({}, Date.now() - 11 * minute);
    expect(
      await forge.device("approve", {
        id: expired.id,
        fingerprint: expired.fingerprint,
      }),
    ).toMatchObject(listAgain);
    const approved = await forge.ask();
    const denied = await forge.ask();
    const waiting = await forge.ask();
    const requests = await forge.list();
    expect(requests.map(({ id }) => id)).not.toContain(expired.id);
    const decide = (verb: string, id: string, on = project) => {
      const fingerprint =
        requests.find((request) => request.id === id)?.fingerprint ??
        "a".repeat(64);
      return forge.device(
        verb,
        verb === "approve" ? { id, fingerprint } : { id },
        on,
      );
    };
    expect(await decide("approve", approved.id)).toMatchObject({ ok: true });
    expect(await decide("deny", denied.id)).toMatchObject({ ok: true });
    const before = await forge.saved();
    for (const verb of ["approve", "deny"]) {
      const refusals = [];
      for (const id of ["missing", expired.id, approved.id, denied.id])
        refusals.push(await decide(verb, id));
      refusals.push(await decide(verb, waiting.id, "other"));
      for (const refusal of refusals) {
        expect(refusal).toMatchObject(listAgain);
        expect(refusal).toEqual(refusals[0]!);
      }
      expect(await decide(verb, waiting.id, "ghost")).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID", message: "Project is not registered" },
      });
    }
    expect(await forge.device("requests", {}, "ghost")).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID", message: "Project is not registered" },
    });
    expect(await forge.saved()).toEqual(before);
    expect((await forge.list()).map(({ id }) => id)).toEqual([waiting.id]);
  },
);

check(
  "two approvals at once give one success across independent connections",
  async (forge) => {
    const { id, fingerprint } = await forge.ask();
    await forge.store((first, seal) =>
      forge.store((second) => {
        second.exec("PRAGMA busy_timeout=0");
        const decide = (db: Db) =>
          approve(db, seal, id, fingerprint, Date.now());
        const all = first.all.bind(first);
        let attempted = false;
        first.all = (sql, params) => {
          const rows = all(sql, params);
          if (!attempted && rows[0]?.signature !== undefined) {
            attempted = true;
            expect(() => decide(second)).toThrow(/locked|busy/i);
          }
          return rows;
        };
        expect(decide(first).id).toBe(id);
        expect(attempted).toBeTrue();
        expect(() => decide(second)).toThrow(listAgain.error.message);
      }),
    );
  },
);

check(
  "oversized session, agent and harness labels are refused",
  async (forge) => {
    for (const field of ["session", "agent", "harness"]) {
      let failure: unknown;
      await forge
        .ask({ [field]: "x".repeat(16384) })
        .catch((error: unknown) => (failure = error));
      expect(failure).toMatchObject({ error: { code: "INPUT_INVALID" } });
    }
    expect(await forge.list()).toEqual([]);
  },
);

check(
  "a reader does not delay a refusal or a successful decision",
  async (forge) => {
    const { id } = await forge.ask();
    await forge.store(async (db) => {
      db.exec("BEGIN");
      db.all("SELECT * FROM serve_approvals");
      await forge.ask();
      const start = performance.now();
      expect(await forge.device("deny", { id: "missing" })).toMatchObject(
        listAgain,
      );
      expect(await forge.device("deny", { id })).toMatchObject({
        ok: true,
        warnings: [],
      });
      expect(performance.now() - start).toBeLessThan(4000);
    });
  },
);

check("a held writer gives a retryable busy refusal", async (forge) => {
  const { id } = await forge.ask();
  await forge.store(async (db) => {
    db.exec("BEGIN IMMEDIATE");
    expect(await forge.device("deny", { id })).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        retry: "safe",
        message: "The Serve database is busy. Run the command again.",
      },
    });
  });
  expect(await forge.device("deny", { id })).toMatchObject({ ok: true });
});

check("automatic rollback preserves the original failure", async (forge) => {
  await forge.store((db) => {
    const original = new Error("initial failure");
    expect(() =>
      db.transaction(() => {
        db.exec("ROLLBACK");
        throw original;
      }),
    ).toThrow(original);
  });
});

for (const verb of ["approve", "deny"]) {
  const args =
    verb === "approve"
      ? { id: "missing", fingerprint: "a".repeat(64) }
      : { id: "missing" };
  check(verb + " leaves an uninitialized directory absent", async (forge) => {
    const dataDir = join(forge.root, "absent");
    expect(
      await invoke("serve.device-" + verb, { dataDir, project, ...args }),
    ).toMatchObject({
      ok: false,
      error: { message: "Run forge serve init first" },
    });
    expect(existsSync(dataDir)).toBeFalse();
  });
  check(verb + " creates no files for an unopened project", async (forge) => {
    const before = readdirSync(forge.dataDir).sort();
    expect(await forge.device(verb, args, "other")).toMatchObject(listAgain);
    expect(readdirSync(forge.dataDir).sort()).toEqual(before);
  });
}

check(
  "concurrent foreground commands return one success and one refusal",
  async (forge) => {
    const { id } = await forge.ask();
    const { fingerprint } = (await forge.list())[0]!;
    const replies = await Promise.all(
      [1, 2].map(() => forge.device("approve", { id, fingerprint })),
    );
    expect(replies.filter(({ ok }) => ok)).toHaveLength(1);
    expect(replies.find(({ ok }) => !ok)).toMatchObject(listAgain);
  },
);

check("hostile labels are escaped in JSON and in text", async (forge) => {
  const { id } = await forge.ask({
    session: "s\n\u001b",
    agent: "a\r\u0007",
    harness: "h\n\u001b",
    name: "ok\u001b[2J\u202e\u200b",
    requester: "owner\nstatus: approved",
    device: "a\\u200b",
  });
  const safe = {
    session: "s\\u000a\\u001b",
    agent: "a\\u000d\\u0007",
    harness: "h\\u000a\\u001b",
    name: "ok\\u001b[2J\\u202e\\u200b",
    requester: "owner\\u000astatus: approved",
    device: "a\\u005cu200b",
  };
  const [request] = await forge.list();
  expect(request).toMatchObject(safe);
  const where = ["--data-dir", forge.dataDir, "--project", project, "--text"];
  for (const { stdout: printed } of [
    await forge.cli("serve", "device", "requests", ...where),
    await forge.cli(
      ...["serve", "device", "approve", ...where, "--id", id],
      ...["--fingerprint", request!.fingerprint],
    ),
  ]) {
    for (const label of Object.values(safe)) expect(printed).toContain(label);
    expect(printed).toMatch(/^[\n -~]+$/);
    expect(printed).not.toMatch(/^\s*status: approved/m);
  }
});

check(
  "listing writes nothing, with or without earlier requests",
  async (forge) => {
    expect(await forge.device("requests", {}, "other")).toMatchObject({
      ok: true,
      result: { requests: [] },
    });
    expect(existsSync(join(forge.dataDir, "other.sqlite"))).toBeFalse();
    const untouched = files(forge.dataDir);
    expect(await forge.list()).toEqual([]);
    expect(files(forge.dataDir)).toEqual(untouched);
    await forge.ask();
    await forge.ask({}, Date.now() - 11 * minute);
    const asked = files(forge.dataDir);
    expect(await forge.list()).toHaveLength(1);
    expect(files(forge.dataDir)).toEqual(asked);
    const missing = join(forge.root, "missing");
    expect(
      await invoke("serve.device-requests", { dataDir: missing, project }),
    ).toMatchObject({
      ok: false,
      error: { message: "Run forge serve init first" },
    });
    expect(existsSync(missing)).toBeFalse();
  },
);

check(
  "listing right after a restore leaves the registry unchanged",
  async (forge) => {
    await forge.ask();
    const out = join(forge.root, "backup");
    const dataDir = join(forge.root, "restored");
    for (const [op, input] of [
      ["serve.backup", { dataDir: forge.dataDir, out }],
      ["serve.restore", { from: out, dataDir }],
    ] as const)
      expect(await invoke(op, input)).toMatchObject({ ok: true });
    const list = () => invoke("serve.device-requests", { dataDir, project });
    const registry = join(dataDir, "serve-meta.sqlite");
    const restored = readFileSync(registry);
    expect(await list()).toMatchObject({ ok: true });
    expect(readFileSync(registry).equals(restored)).toBeTrue();
    writeFileSync(registry, "");
    const init = { error: { message: "Run forge serve init first" } };
    expect(await list()).toMatchObject(init);
    expect(readFileSync(registry)).toHaveLength(0);
    rmSync(registry);
    expect(await list()).toMatchObject(init);
    expect(existsSync(registry)).toBeFalse();
  },
);

check(
  "a damaged approval table is refused clearly and left alone",
  async (forge) => {
    const { id } = await forge.ask();
    const { fingerprint } = (await forge.list())[0]!;
    await forge.store((db) =>
      db.exec("UPDATE serve_approvals SET signature='bad'"),
    );
    const before = await forge.saved();
    for (const reply of [
      await forge.device("requests", {}),
      await forge.device("approve", { id, fingerprint }),
      await forge.device("deny", { id }),
    ])
      expect(reply).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message:
            "Invalid approval store: this project's device approvals are damaged. Nothing was changed.",
        },
      });
    expect(await forge.saved()).toEqual(before);
  },
);

check("an agent session can't decide requests", async (forge) => {
  const { id } = await forge.ask();
  const { fingerprint } = (await forge.list())[0]!;
  const before = await forge.saved();
  process.env.CLAUDECODE = "1";
  for (const [verb, args] of [
    ["approve", { id, fingerprint }],
    ["deny", { id }],
  ] as const)
    expect(await forge.device(verb, args)).toMatchObject({
      ok: false,
      error: { code: "HUMAN_REQUIRED" },
    });
  expect(await forge.saved()).toEqual(before);
  expect(await forge.list()).toHaveLength(1);
});

check("agents and MCP clients can't list or decide requests", async (forge) => {
  const { id } = await forge.ask();
  const { fingerprint } = (await forge.list())[0]!;
  const before = await forge.saved();
  const assembly = await createAssembly({
    root: forge.root,
    deviceRoot: join(forge.root, "device"),
  });
  const { catalog } = assembly;
  const call = localCall(assembly);
  const where = { dataDir: forge.dataDir, project };
  const inputs = {
    "serve.up": where,
    "serve.device-requests": where,
    "serve.device-approve": { ...where, id, fingerprint },
    "serve.device-deny": { ...where, id },
  };
  const mcp = createMcpHandlers(catalog, { expose: Object.keys(inputs) }, call);
  try {
    const tools = JSON.stringify(mcp.listTools());
    expect(tools).toContain("catalog_call");
    expect(tools).not.toMatch(/serve[._](?:device|up)/);
    for (const [op, input] of Object.entries(inputs)) {
      expect(await mcp.callTool(op.replace(".", "_"), input)).toBeUndefined();
      const agent = { ...call, caller: "agent" as const };
      for (const [reply, code] of [
        [await mcp.callTool("catalog_call", { op, input }), "UNAVAILABLE"],
        [await dispatch(catalog, op, input, agent), "UNAVAILABLE"],
        [
          await dispatch(catalog, op, input, { ...agent, foreground: true }),
          "UNKNOWN_COMMAND",
        ],
      ] as const)
        expect(reply).toMatchObject({ ok: false, error: { code } });
    }
  } finally {
    await assembly.close();
  }
  expect(await forge.saved()).toEqual(before);
  expect((await forge.list()).map((request) => request.id)).toEqual([id]);
});

function applicant() {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = String(pair.publicKey.export({ format: "jwk" }).x);
  return {
    input: { ...labels, publicKey },
    fingerprint: createHash("sha256")
      .update(Buffer.from(publicKey, "base64url"))
      .digest("hex"),
    proof(id: string, on = project) {
      const signature = sign(
        null,
        deviceLoginMessage(on, id, publicKey),
        pair.privateKey,
      ).toString("base64url");
      return { id, publicKey, signature };
    },
  };
}

async function network(
  forge: ReturnType<typeof server>,
  selected: string | undefined,
  run: (post: PostDevice) => Promise<void>,
) {
  const port = await freePort();
  const stop = new AbortController();
  const running = invoke(
    "serve.start",
    {
      dataDir: forge.dataDir,
      port,
      ...(selected === undefined ? {} : { deviceRequests: selected }),
    },
    stop.signal,
  );
  const base = `http://127.0.0.1:${port}`;
  async function send(
    path: string,
    input: unknown,
    headers: Record<string, string> = {},
    method = "POST",
  ) {
    const response = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body:
        typeof input === "string" ||
        input instanceof Uint8Array ||
        input instanceof ReadableStream
          ? input
          : JSON.stringify(input),
      signal: AbortSignal.timeout(5000),
    });
    const headersReceived = new Headers(response.headers);
    headersReceived.delete("date");
    return {
      status: response.status,
      headers: Object.fromEntries(headersReceived),
      text: await response.text(),
    };
  }
  try {
    for (let i = 0; i < 60; i++) {
      if (
        await fetch(base + "/healthz", {
          signal: AbortSignal.timeout(2000),
        }).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
      await Promise.race([
        Bun.sleep(50),
        running.then(() => {
          throw new Error("server stopped before becoming ready");
        }),
      ]);
    }
    await run(send);
  } finally {
    stop.abort();
    await running;
  }
}

const askPath = "/device/request";
const redeemPath = "/device/redeem";
type PostDevice = (
  path: string,
  input: unknown,
  headers?: Record<string, string>,
  method?: string,
) => Promise<{ status: number; headers: Record<string, string>; text: string }>;
async function fileRequest(
  post: PostDevice,
  client: ReturnType<typeof applicant>,
) {
  const reply = await post(askPath, client.input);
  expect(reply.status).toBe(200);
  const request = JSON.parse(reply.text) as {
    id: string;
    fingerprint: string;
    expiresAt: number;
  };
  expect(request).toEqual({
    id: expect.stringMatching(/^[\w-]{43}$/) as string,
    fingerprint: client.fingerprint,
    expiresAt: expect.any(Number) as number,
  });
  return { id: request.id, fingerprint: request.fingerprint };
}

async function exercise(post: PostDevice, token: string) {
  const command = (op: string, input: object) =>
    post(
      "/p/proj/command",
      {
        requestId: op.replace(".", "-"),
        op,
        input,
        context: { actor: { kind: "agent", id: labels.agent } },
      },
      { authorization: "Bearer " + token },
    );
  const created = await command("issue.create", { title: "Network request" });
  expect(created.status).toBe(200);
  const { result } = JSON.parse(created.text) as { result: { id: string } };
  const read = () => command("issue.show", { id: result.id });
  expect((await read()).status).toBe(200);
  return read;
}

check(
  "network device routes are unknown by default and for an absent project",
  async (forge) => {
    for (const selected of [undefined, "absent"])
      await network(forge, selected, async (post) => {
        const before = files(forge.dataDir);
        const client = applicant();
        const unknown = await post("/unknown", client.input);
        expect(await post(askPath, client.input)).toEqual(unknown);
        expect(await post(redeemPath, client.proof("x"))).toEqual(unknown);
        expect(files(forge.dataDir)).toEqual(before);
      });
  },
);

check(
  "network device input is bounded and browser or public host requests never open the store",
  async (forge) => {
    await network(forge, "other", async (post) => {
      const before = files(forge.dataDir);
      const client = applicant();
      const unknown = await post("/unknown", {});
      const invalid = Buffer.from(JSON.stringify(client.input));
      invalid[invalid.indexOf(labels.name)] = 255;
      for (const path of [askPath, redeemPath]) {
        for (const refusal of [
          await post(path, client.input, {}, "PUT"),
          await post(path, client.input, { "content-type": "text/plain" }),
          await post(path, client.input, { origin: "null" }),
          await post(path, client.input, { host: "public.example.org" }),
          await post(path, "{"),
          await post(path, invalid),
          await post(
            path,
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(Buffer.from(JSON.stringify(client.input)));
                controller.enqueue(Buffer.alloc(8193, 32));
                controller.close();
              },
            }),
          ),
          await post(path, JSON.stringify(client.input) + " ".repeat(8193)),
        ])
          expect(refusal).toEqual(unknown);
      }
      expect(files(forge.dataDir)).toEqual(before);
      await fileRequest(post, client);
      expect(await forge.list()).toEqual([]);
    });
  },
);

check(
  "network device approval yields one uncached token under contention and revocation stops it",
  async (forge) => {
    await network(forge, project, async (post) => {
      const client = applicant();
      const logs = spyOn(console, "error").mockImplementation(() => {});
      const audit = spyOn(console, "log").mockImplementation(() => {});
      try {
        const request = await fileRequest(post, client);
        expect(await forge.list()).toEqual([
          { ...labels, ...request, project, expiresAt: expect.any(Number) },
        ]);
        const proof = client.proof(request.id);
        const redeem = () => post(redeemPath, proof);
        const refused = await post("/unknown", {});
        expect(await redeem()).toEqual(refused);
        expect((await forge.device("approve", request)).ok).toBe(true);
        for (const headers of [
          { origin: "null" },
          { host: "public.example.org" },
          { "content-type": "text/plain" },
        ] as Record<string, string>[])
          expect(await post(redeemPath, proof, headers)).toEqual(refused);
        for (const wrong of [
          applicant().proof(request.id),
          client.proof(request.id, "other"),
          client.proof("A".repeat(43)),
          { ...proof, signature: "bad" },
        ])
          expect(await post(redeemPath, wrong)).toEqual(refused);
        const [winner, loser] = (await Promise.all([redeem(), redeem()])).sort(
          (a, b) => a.status - b.status,
        );
        if (!winner || !loser)
          throw new Error("Expected both redemption responses");
        expect(loser).toEqual(refused);
        expect(await redeem()).toEqual(refused);
        expect(winner.status).toBe(200);
        expect(winner.headers["cache-control"]).toBe("no-store");
        const { token } = JSON.parse(winner.text) as { token: string };
        expect(JSON.parse(winner.text)).toEqual({ token });
        const read = await exercise(post, token);
        const id = token.split(".")[0]!.slice(4);
        const listed = await forge.device("list", {});
        expect(listed.ok).toBe(true);
        const { devices } = listed.result as {
          devices: Record<string, unknown>[];
        };
        expect(devices.filter((device) => device.id === id)).toEqual([
          {
            id,
            name: labels.device,
            created: null,
            revoked: null,
            expires: expect.any(Number) as number,
          },
        ]);
        expect((await forge.device("revoke", { id })).ok).toBe(true);
        expect((await read()).status).toBe(401);
        for (const secret of [token, proof.signature, proof.publicKey])
          expect(
            JSON.stringify([logs.mock.calls, audit.mock.calls]),
          ).not.toContain(secret);
      } finally {
        audit.mockRestore();
        logs.mockRestore();
      }
    });
  },
);

check(
  "network device denial and expiry match every other refusal",
  async (forge) => {
    await network(forge, project, async (post) => {
      const client = applicant();
      const refused = await post("/unknown", {});
      for (const verb of ["deny", "approve"]) {
        const request = await fileRequest(post, client);
        expect(
          (
            await forge.device(
              verb,
              verb === "deny" ? { id: request.id } : request,
            )
          ).ok,
        ).toBe(true);
        const time = Date.now();
        const clock = spyOn(Date, "now").mockReturnValue(
          time + (verb === "approve" ? 11 * minute : 0),
        );
        try {
          expect(await post(redeemPath, client.proof(request.id))).toEqual(
            refused,
          );
        } finally {
          clock.mockRestore();
        }
      }
    });
  },
);

check(
  "network device flood stops writing at sixteen, keeps minted access live and recovers at expiry",
  async (forge) => {
    const minted = await forge.device("mint", {
      device: "old",
      session: "old",
      agent: labels.agent,
      ttlMs: 60 * minute,
    });
    const { token } = minted.result as { token: string };
    await network(forge, project, async (post) => {
      const client = applicant();
      for (let i = 0; i < 16; i++) await fileRequest(post, client);
      expect(await forge.list()).toHaveLength(16);
      const before = await forge.saved();
      const refused = await post("/unknown", {});
      const flood = Promise.all(
        Array.from({ length: 32 }, () => post(askPath, client.input)),
      );
      const [, replies] = await Promise.all([exercise(post, token), flood]);
      for (const reply of replies) expect(reply).toEqual(refused);
      expect(await forge.saved()).toEqual(before);
      const clock = spyOn(Date, "now").mockReturnValue(
        Date.now() + 11 * minute,
      );
      try {
        await fileRequest(post, client);
        expect(await forge.list()).toHaveLength(1);
      } finally {
        clock.mockRestore();
      }
    });
  },
);
