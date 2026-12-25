import { timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, test } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { rsaFixture } from "../cloud/clerk-mcp.fixture.ts";
import {
  aggregateMetrics,
  createInstrumentedProject,
  emitBench,
  runnerInfo,
  type OpMetrics,
} from "./bench-helpers.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const FRONTEND = "https://clerk.example.com";
const ORIGIN = "https://w.example";
const PINNED = `${ORIGIN}/p/a/mcp`;
const UNIFIED = `${ORIGIN}/mcp`;
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;

test("worker, /mcp, directory and foreign-token DO round trips", async () => {
  emitBench({ suite: "cloud-worker-mcp", meta: runnerInfo() });
  const { pem, sign } = await rsaFixture();
  const { inst } = await createInstrumentedProject({
    issues: 5000,
    comments: 500,
    notes: 200,
    decisions: 50,
    links: 200,
    checkpointBucketsMax: 64,
  });
  try {
    const port = createClerkMcpPort(publishableKey, "sk_test_x", { jwtKey: pem });
    const worker = createWorker(undefined, undefined, false, () => port);
    let projectDoHops = 0;
    let directoryDoHops = 0;
    let foreignDoHops = 0;
    const projectOps: string[] = [];
    const makeEnv = (admitted: string, ownerSubject: string, useMemberRoles: boolean) => ({
      FORGE_CLOUD_PROJECT: "a",
      FORGE_V3_PROJECTS: admitted,
      FORGE_CLOUD_ID_PREFIX: "forge",
      CLERK_PUBLISHABLE_KEY: publishableKey,
      CLERK_SECRET_KEY: "fixture-secret",
      CLERK_ISSUER: FRONTEND,
      CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
      FORGE_OWNER_SUBJECT: ownerSubject,
      DIRECTORY: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async (req: Request) => {
            directoryDoHops += 1;
            const path = new URL(req.url).pathname;
            if (path.includes("member-roles")) {
              if (useMemberRoles)
                return Response.json({
                  ok: true,
                  value: {
                    roles: Object.fromEntries(
                      admitted.split(",").map((p) => [p, "member"]),
                    ),
                  },
                });
              return Response.json(
                { ok: false, error: { code: "UNKNOWN_COMMAND" } },
                { status: 404 },
              );
            }
            return Response.json({ ok: true, value: { active: true, role: "member" } });
          },
        }),
      },
      PROJECTS: {
        idFromName: (name: string) => name,
        get: (id: unknown) => ({
          fetch: async (req: Request) => {
            const name = String(id);
            if (name !== "a") {
              foreignDoHops += 1;
              return Response.json({ ok: false }, { status: 401 });
            }
            projectDoHops += 1;
            const cloned = req.clone();
            const txt = await cloned.text().catch(() => "");
            if (txt.includes('"op"')) {
              try {
                const parsed = JSON.parse(txt) as { op?: string };
                if (parsed.op) projectOps.push(parsed.op);
              } catch {
                projectOps.push("unparsed");
              }
            } else {
              projectOps.push(new URL(req.url).pathname);
            }
            return inst.f.fetch(req);
          },
        }),
      },
    });

    const pinnedToken = await sign({ aud: PINNED, sub: "user_owner" });
    const unifiedToken = await sign({ aud: UNIFIED, sub: "user_owner" });
    const memberToken = await sign({ aud: UNIFIED, sub: "user_member" });

    const callMcp = async (
      name: string,
      url: string,
      tok: string,
      body: Record<string, unknown>,
      env: Record<string, unknown>,
      extraHeaders: Record<string, string> = {},
    ) => {
      projectDoHops = 0;
      directoryDoHops = 0;
      foreignDoHops = 0;
      projectOps.length = 0;
      const { value, m } = await inst.measure(async () => {
        const res = await worker.fetch(
          new Request(url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${tok}`,
              "Content-Type": "application/json",
              ...extraHeaders,
            },
            body: JSON.stringify(body),
          }),
          env as never,
        );
        const text = await res.text();
        return { status: res.status, text, bytes: Buffer.byteLength(text), etag: res.headers.get("etag") };
      });
      m.responseBytes = value.bytes;
      emitBench({
        suite: "cloud-worker-mcp",
        op: name,
        status: value.status,
        projectDoHops,
        directoryDoHops,
        foreignDoHops,
        projectOps: [...projectOps],
        responseBytes: value.bytes,
        wallMs: m.wallMs,
        cpuMs: m.cpuMs,
        sqlExecs: m.sqlExecs,
        sqlRowsRead: m.sqlRowsRead,
        logLines: m.logLines,
        logBytes: m.logBytes,
      });
      return value;
    };

    const singleEnv = makeEnv("a", "user_owner", true);
    await callMcp("pinned.initialize", PINNED, pinnedToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    }, singleEnv);
    const fullList = await callMcp("pinned.tools_list.full", PINNED, pinnedToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    }, singleEnv);
    await callMcp(
      "pinned.tools_list.full_etag_hit",
      PINNED,
      pinnedToken,
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      singleEnv,
      fullList.etag ? { "If-None-Match": fullList.etag } : {},
    );
    await callMcp(
      "pinned.tools_list.compact",
      `${PINNED}?profile=compact`,
      pinnedToken,
      { jsonrpc: "2.0", id: 4, method: "tools/list" },
      singleEnv,
    );
    await callMcp("pinned.tools_call.issue_show", PINNED, pinnedToken, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "issue_show", arguments: { id: "forge-1" } },
    }, singleEnv);
    await callMcp("pinned.tools_call.issue_list", PINNED, pinnedToken, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "issue_list", arguments: { limit: 50 } },
    }, singleEnv);
    await callMcp("pinned.tools_call.memory_search", PINNED, pinnedToken, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: "hibernation durable" } },
    }, singleEnv);
    await callMcp("pinned.tools_call.unknown_tool", PINNED, pinnedToken, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "custom_missing_tool", arguments: {} },
    }, singleEnv);

    await callMcp("unified.tools_list.full", UNIFIED, unifiedToken, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/list",
    }, singleEnv);
    await callMcp(
      "unified.tools_list.compact",
      `${UNIFIED}?profile=compact`,
      unifiedToken,
      { jsonrpc: "2.0", id: 10, method: "tools/list" },
      singleEnv,
    );
    await callMcp("unified.tools_call.issue_list", UNIFIED, unifiedToken, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "issue_list", arguments: { project: "a", limit: 50 } },
    }, singleEnv);

    const twentyProjects = Array.from({ length: 20 }, (_, i) =>
      i === 0 ? "a" : `p${i}`,
    ).join(",");
    const multiEnv = makeEnv(twentyProjects, "user_owner", true);
    await callMcp("unified.member.20_projects.roles_batch", UNIFIED, memberToken, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "issue_show", arguments: { project: "a", id: "forge-1" } },
    }, multiEnv);
    const multiFallbackEnv = makeEnv(twentyProjects, "user_owner", false);
    await callMcp("unified.member.20_projects.no_roles_batch", UNIFIED, memberToken, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "issue_show", arguments: { project: "a", id: "forge-1" } },
    }, multiFallbackEnv);

    const foreignToken = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;
    const foreignSamples: OpMetrics[] = [];
    for (const admittedCount of [1, 5, 20]) {
      const list = Array.from({ length: admittedCount }, (_, i) =>
        i === 0 ? "a" : `p${i}`,
      ).join(",");
      const fEnv = makeEnv(list, "user_owner", true);
      projectDoHops = 0;
      foreignDoHops = 0;
      const { value, m } = await inst.measure(async () => {
        const res = await worker.fetch(
          new Request("https://w.example/p/a/command", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${foreignToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              op: "issue.show",
              requestId: `ft-${admittedCount}`,
              input: { id: "forge-1" },
              context: { actor: { kind: "agent", id: "x" }, session: { id: "x" } },
            }),
          }),
          fEnv as never,
        );
        const text = await res.text();
        return { status: res.status, bytes: Buffer.byteLength(text) };
      });
      foreignSamples.push(m);
      emitBench({
        suite: "cloud-worker-mcp",
        op: `foreign_token_401.${admittedCount}_projects`,
        status: value.status,
        projectDoHops,
        foreignDoHops,
        totalDoHops: projectDoHops + foreignDoHops,
        wallMs: m.wallMs,
        cpuMs: m.cpuMs,
        sqlExecs: m.sqlExecs,
      });
    }
    expect(foreignSamples.length).toBe(3);

    const authOnlySamples: OpMetrics[] = [];
    for (let i = 0; i < 5; i++) {
      const { m } = await inst.measure(async () => {
        await worker.fetch(
          new Request(PINNED, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${pinnedToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }),
          }),
          singleEnv as never,
        );
      });
      authOnlySamples.push(m);
    }
    emitBench({
      suite: "cloud-worker-mcp",
      op: "pinned.ping_with_jwt_verify",
      ...aggregateMetrics(authOnlySamples),
    });
  } finally {
    inst.close();
  }
});
