import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mcpCommandBody } from "../../cloud/src/mcp-project.ts";
import { Project } from "../../cloud/src/project.ts";
import {
  createV3Host,
  type V3HostOptions,
} from "../../cloud/src/serve-bridge.ts";
import { archivedCheck } from "../../cloud/src/v3-checkpoint.ts";
import { commandV3 } from "../../cloud/src/v3-commands.ts";
import { sealOf } from "../../cloud/src/v3-seal.ts";
import { recoverV3 } from "../../cloud/src/v3-store.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail } from "../../src/serve/errors.ts";
import { ProjectStore } from "../../src/serve/project-store.ts";
import { Registry } from "../../src/serve/registry.ts";
import { createServeServer } from "../../src/serve/server.ts";
import { makeDatabase, makeOpener, type TestDatabase } from "./support.ts";

setDefaultTimeout(30_000);

type Json = Record<string, unknown>;

interface ListedTool {
  readonly name: string;
  readonly annotations?: { readonly readOnlyHint?: boolean };
}

interface RpcReply {
  readonly result?: {
    readonly protocolVersion?: unknown;
    readonly serverInfo?: { readonly name?: unknown };
    readonly tools?: readonly ListedTool[];
    readonly isError?: boolean;
    readonly structuredContent?: unknown;
    readonly content?: readonly { readonly text?: unknown }[];
  };
  readonly error?: { readonly code?: unknown; readonly message?: unknown };
}

interface Harness {
  readonly url: string;
  readonly port: number;
  readonly adminToken: string;
  mcpHandlerCalls(): number;
  openProject(project?: string): Promise<{ db: SqlDatabase; seal: string }>;
  close(): Promise<void>;
}

async function harness(
  options?: V3HostOptions,
  onAuthorize?: (presented: string) => void,
  onBodyRead?: (route: string) => void,
): Promise<Harness> {
  const registryDb = makeDatabase();
  const registry = new Registry(registryDb);
  const adminToken = registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  registry.register("other", "/data/other.sqlite", 1);
  const opener = makeOpener();
  const projects = new ProjectStore(registry, "/data", opener.open, (db) =>
    (db as TestDatabase).close(),
  );
  const host = createV3Host(options ?? {});
  const tokens =
    onAuthorize === undefined
      ? host.tokens
      : {
          ...host.tokens,
          async authorize(
            db: SqlDatabase,
            seal: string,
            presented: string,
            now: number,
            project?: string,
          ) {
            const identity = await host.tokens.authorize(
              db,
              seal,
              presented,
              now,
              project,
            );
            onAuthorize(presented);
            return identity;
          },
        };
  let calls = 0;
  const server = createServeServer({
    registry,
    projects,
    handler: async (call) => {
      if (call.route === "mcp") calls += 1;
      return host.handler(call);
    },
    tokens,
    ...(onBodyRead === undefined ? {} : { onBodyRead }),
    closeRegistry: () => registryDb.close(),
  });
  const { port } = await server.listen(0);
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    adminToken,
    mcpHandlerCalls: () => calls,
    openProject: async (project = "proj") => {
      const handle = await projects.open(project);
      return { db: handle.db, seal: handle.seal };
    },
    close: async () => {
      await server.close();
      await host.close();
    },
  };
}

async function useHarness(
  options: V3HostOptions | undefined,
  run: (h: Harness) => Promise<void>,
  onAuthorize?: (presented: string) => void,
  onBodyRead?: (route: string) => void,
): Promise<void> {
  const h = await harness(options, onAuthorize, onBodyRead);
  try {
    await run(h);
  } finally {
    await h.close();
  }
}

const post = (
  h: Harness,
  path: string,
  token: string | undefined,
  body: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> =>
  fetch(`${h.url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body,
  });

const postJson = (
  h: Harness,
  path: string,
  token: string | undefined,
  body: unknown,
): Promise<Response> => post(h, path, token, JSON.stringify(body));

const rpc = (method: string, params?: unknown, id: string | number = 1) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    ...(params === undefined ? {} : { params }),
  });

const callTool = (name: string, args: unknown, id: string | number = 1) =>
  rpc("tools/call", { name, arguments: args }, id);

const mcp = (
  h: Harness,
  token: string | undefined,
  body: string,
  project = "proj",
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> => post(h, `/p/${project}/mcp`, token, body, headers);

const replyOf = async (response: Response): Promise<RpcReply> =>
  (await response.json()) as RpcReply;

const toolText = (reply: RpcReply): string => {
  const text = reply.result?.content?.[0]?.text;
  return typeof text === "string" ? text : "";
};

const structured = (reply: RpcReply): Json => {
  expect(reply.result?.isError).toBe(false);
  return reply.result?.structuredContent as Json;
};

const catalog = (
  h: Harness,
  token: string,
  op: string,
  input: unknown,
  id: string | number = 1,
): Promise<Response> =>
  mcp(h, token, callTool("catalog_call", { op, input }, id));

const mint = async (
  h: Harness,
  project = "proj",
): Promise<{ readonly id: string; readonly token: string }> => {
  const response = await postJson(h, `/p/${project}/devices`, h.adminToken, {
    device: `${project}-laptop`,
    session: "s1",
    agent: "agent-1",
    harness: "test",
    ttlMs: 3_600_000,
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { value: { id: string; token: string } })
    .value;
};

const command = (
  h: Harness,
  token: string,
  requestId: string,
  op: string,
  input: unknown,
): Promise<Response> =>
  postJson(h, "/p/proj/command", token, {
    requestId,
    op,
    input,
    context: { actor: { kind: "agent", id: "agent-1" } },
  });

const createIssue = async (h: Harness, token: string): Promise<string> => {
  const response = await command(h, token, "create-issue", "issue.create", {
    title: "MCP read seed",
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result?: { id?: unknown } };
  expect(typeof body.result?.id).toBe("string");
  return String(body.result?.id);
};

const toolList = async (
  h: Harness,
  token: string,
): Promise<readonly ListedTool[]> => {
  const listed = await replyOf(await mcp(h, token, rpc("tools/list", {})));
  return listed.result?.tools ?? [];
};

test("an MCP notification is acknowledged with 202 and an empty body", async () => {
  await useHarness(undefined, async (h) => {
    const device = await mint(h);
    const response = await mcp(
      h,
      device.token,
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    );
    expect(response.status).toBe(202);
    expect(response.headers.get("content-length")).toBe("0");
    expect(await response.text()).toBe("");
  });
});

test("a valid device token initializes, lists read tools and calls reads", async () => {
  await useHarness(undefined, async (h) => {
    const device = await mint(h);
    const issueId = await createIssue(h, device.token);
    const initialized = await replyOf(
      await mcp(
        h,
        device.token,
        rpc("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "fixture", version: "1" },
        }),
      ),
    );
    expect(initialized.result?.protocolVersion).toBe("2025-06-18");
    expect(initialized.result?.serverInfo?.name).toBe("forge");
    const tools = await toolList(h, device.token);
    expect(tools.map((tool) => tool.name)).toEqual([
      "issue_orient",
      "project_preflight",
      "catalog_search",
      "catalog_describe",
      "catalog_call",
    ]);
    expect(
      tools.every((tool) => tool.annotations?.readOnlyHint === true),
    ).toBeTrue();
    const oriented = await replyOf(
      await mcp(h, device.token, callTool("issue_orient", { id: issueId })),
    );
    expect(oriented.result?.isError).toBe(false);
    const shown = await replyOf(
      await catalog(h, device.token, "issue_show", { id: issueId }),
    );
    expect(structured(shown).title).toBe("MCP read seed");
  });
});

test("refused bearer cases match on present and missing projects before the handler", async () => {
  await useHarness(undefined, async (h) => {
    const revoked = await mint(h);
    const other = await mint(h, "other");
    const wrong = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;
    const revoke = await postJson(h, "/p/proj/revoke", h.adminToken, {
      id: revoked.id,
    });
    expect(revoke.status).toBe(200);
    const calls = h.mcpHandlerCalls();
    const cases: readonly (readonly [string | undefined, number])[] = [
      [undefined, 401],
      ["not-a-device-token", 403],
      [wrong, 401],
      [revoked.token, 401],
      [other.token, 401],
    ];
    for (const [token, status] of cases) {
      const present = await mcp(h, token, rpc("initialize"));
      const missing = await mcp(h, token, rpc("initialize"), "ghost");
      expect(present.status).toBe(status);
      expect(missing.status).toBe(status);
      const presentText = await present.text();
      expect(presentText).toBe(await missing.text());
      const headersOf = (response: Response) =>
        Object.fromEntries(
          [...response.headers.entries()]
            .filter(([name]) => name !== "date")
            .sort(([a], [b]) => a.localeCompare(b)),
        );
      expect(headersOf(present)).toEqual(headersOf(missing));
      if (token !== undefined) expect(presentText).not.toContain(token);
    }
    expect(h.mcpHandlerCalls()).toBe(calls);
  });
});

test("write tools are unlisted and direct or catalog writes have no effect", async () => {
  await useHarness(undefined, async (h) => {
    const device = await mint(h);
    const issueId = await createIssue(h, device.token);
    const names = (await toolList(h, device.token)).map((tool) => tool.name);
    for (const write of [
      "issue_create",
      "issue_comment",
      "issue_claim",
      "issue_release",
      "issue_close",
      "issue_update",
      "memory_add",
      "block_register",
      "head_write",
      "orient_and_claim",
    ])
      expect(names).not.toContain(write);
    const direct = await replyOf(
      await mcp(
        h,
        device.token,
        callTool("issue_close", { id: issueId, withoutReceipt: "no" }),
      ),
    );
    expect(direct.result?.isError).toBe(true);
    expect(toolText(direct)).toContain("MCP serves read-only tools");
    const catalogWrite = await replyOf(
      await catalog(h, device.token, "issue.create", {
        title: "Forbidden write",
      }),
    );
    expect(catalogWrite.result?.isError).toBe(true);
    expect(toolText(catalogWrite)).toContain("NOT_FOUND");
    const after = await replyOf(
      await catalog(h, device.token, "issue.list", {}),
    );
    const items = structured(after).items as Json[];
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe("MCP read seed");
    expect(items[0]?.status).toBe("open");
  });
});

test("serve does not list or run a terminal-only command", async () => {
  await useHarness(undefined, async (h) => {
    const device = await mint(h);
    const names = (await toolList(h, device.token)).map((tool) => tool.name);
    expect(names).not.toContain("board_serve");
    const direct = await replyOf(
      await mcp(h, device.token, callTool("board_serve", {})),
    );
    expect(direct.error?.message).toBe("Unknown tool or invalid arguments");
    const nested = await replyOf(
      await catalog(h, device.token, "board.serve", {}),
    );
    expect(nested.result?.isError).toBe(true);
    expect(toolText(nested)).toContain("NOT_FOUND");
  });
});

test("the compact read list is unchanged with zero, one and one hundred blocks", async () => {
  await useHarness(undefined, async (h) => {
    const device = await mint(h);
    const measure = async () => JSON.stringify(await toolList(h, device.token));
    const registerBlock = async (index: number) => {
      const response = await command(
        h,
        device.token,
        `register-block-${index}`,
        "cloud.block-register",
        {
          id: `example.org/block-${index}`,
          version: "1.0.0",
          operations: [
            {
              name: `op.read-${index}`,
              description: `Read operation ${index}`,
              inputSchema: {
                type: "object",
                properties: {},
                additionalProperties: false,
              },
              readOnly: true,
            },
          ],
        },
      );
      expect(response.status).toBe(200);
    };
    const zero = await measure();
    await registerBlock(0);
    const one = await measure();
    for (let index = 1; index < 100; index += 1) await registerBlock(index);
    const hundred = await measure();
    expect(one).toBe(zero);
    expect(hundred).toBe(zero);
    expect((JSON.parse(zero) as readonly unknown[]).length).toBe(5);
  });
});

test("body bounds, rate limits, browser headers and existing serve routes hold", async () => {
  await useHarness(
    { commandRateLimit: { tokenLimit: 2, projectLimit: 20, windowMs: 60_000 } },
    async (h) => {
      const device = await mint(h);
      const issueId = await createIssue(h, device.token);
      for (const headers of [
        { origin: "https://browser.example" },
        { "x-forge-owner": "owner" },
        { "x-forge-owner-expires": String(Date.now() + 60_000) },
      ]) {
        const refused = await mcp(
          h,
          device.token,
          rpc("initialize"),
          "proj",
          headers,
        );
        expect(refused.status).toBe(403);
        expect(
          ((await refused.json()) as { error: { code: string } }).error.code,
        ).toBe("AUTH_FORBIDDEN");
      }
      const tooLarge = await mcp(
        h,
        device.token,
        rpc("initialize", undefined, "x".repeat(70_000)),
      );
      expect(tooLarge.status).toBe(413);
      expect((await replyOf(tooLarge)).error?.code).toBe(-32600);
      for (const id of [1, 2]) {
        const read = await replyOf(
          await catalog(h, device.token, "issue_show", { id: issueId }, id),
        );
        expect(read.result?.isError).toBe(false);
      }
      const limited = await replyOf(
        await catalog(h, device.token, "issue_show", { id: issueId }, 3),
      );
      expect(limited.result?.isError).toBe(true);
      expect(toolText(limited)).toContain("RATE_LIMITED");
      const holder = await fetch(`${h.url}/p/proj/holder?subject=none`, {
        headers: { authorization: `Bearer ${device.token}` },
      });
      expect(holder.status).toBe(200);
      expect(((await holder.json()) as { value: unknown }).value).toBeNull();
    },
  );
});

const sealForTest = (sealText: string) => {
  const scope = createHash("sha256").update(sealText, "utf8").digest("hex");
  return sealOf({ V3_SEAL_KEY: sealText }, { toString: () => scope });
};

const imageForTest = (db: SqlDatabase, sealText: string) => {
  const seal = sealForTest(sealText);
  return {
    seal,
    image: recoverV3(
      db,
      seal,
      archivedCheck(db, {
        admit: Project.admitLeaseRequest,
        failure: () => fail("UNAVAILABLE", "Archived v3 check failed"),
      }),
    ),
  };
};

test("session-bound and sessionless command bodies preserve session rules", async () => {
  await useHarness(undefined, async (h) => {
    const device = await mint(h);
    const issueId = await createIssue(h, device.token);
    const bound = JSON.parse(
      mcpCommandBody(
        "issue.show",
        { id: issueId },
        "serve-mcp:tok",
        "req-bound",
        undefined,
        "s1",
      ),
    ) as { context: { actor: { id: string }; session: { id: string } } };
    expect(bound.context.session.id).toBe("s1");
    for (const sessionId of [undefined, null, ""] as const) {
      const parsed = JSON.parse(
        mcpCommandBody(
          "issue.show",
          { id: issueId },
          "owner",
          "req-default",
          "rev-1",
          sessionId,
        ),
      ) as {
        requestId: string;
        snapshotRev: string;
        context: { actor: { id: string }; session: { id: string } };
      };
      expect(parsed.requestId).toBe("req-default");
      expect(parsed.snapshotRev).toBe("rev-1");
      expect(parsed.context.session.id).toBe("owner");
    }
    const { db, seal: sealText } = await h.openProject("proj");
    const { seal, image } = imageForTest(db, sealText);
    const now = Date.now();
    for (const op of ["issue.orient", "issue.show"] as const) {
      const reply = commandV3(
        db,
        seal,
        image,
        mcpCommandBody(
          op,
          { id: issueId },
          "serve-mcp:sessionless",
          `req-sessionless-${op}`,
          undefined,
          null,
        ),
        {
          project: "proj",
          device: "proj-laptop",
          session: null,
          principal: ["token", "sessionless", "proj-laptop"],
          prefix: "proj",
          expiresAt: now + 60_000,
          now,
          approvalConfig: {},
          fillHeldLease: true,
          mcp: true,
          readOnly: true,
        },
      );
      expect(reply.status).toBe(200);
    }
  });
});

test("an unfinished MCP upload does not block revoke and is refused once finished", async () => {
  let resolveAuthorized: () => void = () => undefined;
  const authorized = new Promise<void>((resolve) => {
    resolveAuthorized = resolve;
  });
  let targetToken = "";
  await useHarness(
    undefined,
    async (h) => {
      const device = await mint(h);
      targetToken = device.token;
      const callsBefore = h.mcpHandlerCalls();
      const payload = rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "slow-client", version: "1" },
      });
      const responsePromise = new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port: h.port,
              path: "/p/proj/mcp",
              method: "POST",
              headers: {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(payload)),
                authorization: `Bearer ${device.token}`,
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.on("end", () =>
                resolve({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString("utf8"),
                }),
              );
            },
          );
          req.on("error", reject);
          req.write(payload.slice(0, 12));
          void authorized.then(async () => {
            try {
              const revoke = await postJson(h, "/p/proj/revoke", h.adminToken, {
                id: device.id,
              });
              expect(revoke.status).toBe(200);
            } finally {
              req.end(payload.slice(12));
            }
          });
        },
      );
      const reply = await responsePromise;
      expect(reply.status).toBe(401);
      expect(
        (JSON.parse(reply.body) as { error: { code: string } }).error.code,
      ).toBe("AUTH_INVALID");
      expect(h.mcpHandlerCalls()).toBe(callsBefore);
    },
    (presented) => {
      if (targetToken !== "" && presented === targetToken) resolveAuthorized();
    },
  );
});

test("an unfinished MCP upload delays only the same token and both succeed once finished", async () => {
  let targetToken = "";
  let firstAuthCount = 0;
  let mcpReads = 0;
  let resolveFirstRead: () => void = () => undefined;
  const firstRead = new Promise<void>((resolve) => {
    resolveFirstRead = resolve;
  });
  let resolveSecondAuth: () => void = () => undefined;
  const secondAuth = new Promise<void>((resolve) => {
    resolveSecondAuth = resolve;
  });
  await useHarness(
    undefined,
    async (h) => {
      const firstDevice = await mint(h);
      const otherDevice = await mint(h);
      targetToken = firstDevice.token;
      const events: string[] = [];
      let sameSecondSettled = false;
      const payload = rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "slow-client", version: "1" },
      });
      let finishFirst: () => void = () => undefined;
      const firstReplyPromise = new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port: h.port,
              path: "/p/proj/mcp",
              method: "POST",
              headers: {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(payload)),
                authorization: `Bearer ${firstDevice.token}`,
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.on("end", () =>
                resolve({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString("utf8"),
                }),
              );
            },
          );
          req.on("error", reject);
          req.write(payload.slice(0, 12));
          finishFirst = () => {
            if (!req.writableEnded) req.end(payload.slice(12));
          };
        },
      );
      let sameSecondPromise: Promise<Response> | undefined;
      try {
        await firstRead;
        sameSecondPromise = mcp(
          h,
          firstDevice.token,
          rpc("initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "same-token", version: "1" },
          }),
        ).then((response) => {
          sameSecondSettled = true;
          events.push("same-second-done");
          return response;
        });
        await secondAuth;
        const otherResponse = await mcp(
          h,
          otherDevice.token,
          rpc("initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "other-token", version: "1" },
          }),
        );
        events.push("other-token-done");
        expect(otherResponse.status).toBe(200);
        expect((await replyOf(otherResponse)).result?.serverInfo?.name).toBe(
          "forge",
        );
        expect(mcpReads).toBe(2);
        expect(sameSecondSettled).toBe(false);
        expect(events).toEqual(["other-token-done"]);
      } finally {
        finishFirst();
      }
      const [firstReply, sameSecondResponse] = await Promise.all([
        firstReplyPromise,
        sameSecondPromise,
      ]);
      expect(firstReply.status).toBe(200);
      expect(
        (JSON.parse(firstReply.body) as RpcReply).result?.serverInfo?.name,
      ).toBe("forge");
      expect(sameSecondResponse.status).toBe(200);
      expect((await replyOf(sameSecondResponse)).result?.serverInfo?.name).toBe(
        "forge",
      );
      expect(mcpReads).toBe(3);
      expect(sameSecondSettled).toBe(true);
      expect(events).toEqual(["other-token-done", "same-second-done"]);
    },
    (presented) => {
      if (targetToken === "" || presented !== targetToken) return;
      firstAuthCount += 1;
      if (firstAuthCount === 2) resolveSecondAuth();
    },
    (route) => {
      if (route !== "mcp") return;
      mcpReads += 1;
      if (mcpReads === 1) resolveFirstRead();
    },
  );
});

test("commandV3 with readOnly refuses a write op and changes nothing", async () => {
  await useHarness(undefined, async (h) => {
    const device = await mint(h);
    await createIssue(h, device.token);
    const { db, seal: sealText } = await h.openProject("proj");
    const { seal, image } = imageForTest(db, sealText);
    const now = Date.now();
    let caught: unknown;
    try {
      commandV3(
        db,
        seal,
        image,
        JSON.stringify({
          requestId: "ro-write",
          op: "issue.create",
          input: { title: "Blocked write" },
          context: {
            actor: { kind: "agent", id: "agent-1" },
            session: { id: "s1" },
          },
        }),
        {
          project: "proj",
          device: "proj-laptop",
          session: "s1",
          principal: ["token", device.id, "proj-laptop"],
          prefix: "proj",
          expiresAt: now + 60_000,
          now,
          approvalConfig: {},
          readOnly: true,
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ForgeFailure);
    expect((caught as ForgeFailure).error.code).toBe("AUTH_FORBIDDEN");
    expect((caught as ForgeFailure).error.message).toBe(
      "Viewer role is read-only",
    );
    const after = await replyOf(
      await catalog(h, device.token, "issue.list", {}),
    );
    const items = structured(after).items as Json[];
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe("MCP read seed");
  });
});

test("serve command continues the stored issue order", async () => {
  await useHarness(undefined, async (h) => {
    const { token } = await mint(h);
    const id = await createIssue(h, token);
    expect(
      (await command(h, token, "second", "issue.create", { title: "Second" }))
        .status,
    ).toBe(200);
    const list = async (input: object) =>
      (await (await command(h, token, "read", "issue.list", input)).json()) as {
        result: { next?: string; items: Json[]; truncated: boolean };
      };
    const first = await list({ limit: 1 });
    expect(first.result.items.map((item) => item.id)).toEqual([id]);
    expect(first.result.next).toBeString();
    expect(
      (await command(h, token, "third", "issue.create", { title: "Third" }))
        .status,
    ).toBe(200);
    const middle = await list({ after: first.result.next, limit: 1 });
    expect(middle.result.items.map((item) => item.title)).toEqual(["Second"]);
    const last = await list({ after: middle.result.next });
    expect(last.result.items.map((item) => item.title)).toEqual(["Third"]);
    expect(last.result.truncated).toBe(false);
  });
}, 30000);
