import { expect, test } from "bun:test";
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
    "serve.device-requests": where,
    "serve.device-approve": { ...where, id, fingerprint },
    "serve.device-deny": { ...where, id },
  };
  const mcp = createMcpHandlers(catalog, { expose: Object.keys(inputs) }, call);
  try {
    const tools = JSON.stringify(mcp.listTools());
    expect(tools).toContain("catalog_call");
    expect(tools).not.toMatch(/serve[._]device/);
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
