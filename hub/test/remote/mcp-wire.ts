import { expect } from "bun:test";
import { once } from "node:events";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { hasSecretPattern } from "../../src/contract/errors.ts";
import { TOKEN_PREFIX } from "../../src/contract/ids.ts";
import type { ToolEnvelope } from "../../src/contract/mcp.ts";

import { createHubCore } from "../../src/core/index.ts";
import { createRemoteHandler, hashSecret } from "../../src/remote/index.ts";
import type { BaseFixture } from "../core/base-fixture.ts";
import { a, onFixtureCleanup } from "../core/fixture.ts";

export const token = TOKEN_PREFIX + "a".repeat(43);
export const eras = ["2025-11-25", "2026-07-28"] as const;
export type Era = (typeof eras)[number];
export const ok = (op: string, result: unknown) =>
  ({ op, result, ok: true, status: "OK", warnings: [] }) as const;
export const fail = (code: string, message = code, pointer?: string) => ({
  code,
  message,
  retry: "never",
  ...(pointer === undefined ? {} : { pointer }),
});
export const denied = (error: ReturnType<typeof fail>, op?: string) => ({
  ok: false,
  status: "FAIL",
  error,
  ...(op === undefined ? {} : { op, warnings: [] }),
});
const clientInfo = { name: "fixture", version: "1" };

export function promptly<T>(operation: Promise<T>) {
  const overdue = once(AbortSignal.timeout(3_000), "abort").then(() => {
    throw new Error("Wait did not settle within 3 seconds");
  });
  return Promise.race([operation, overdue]);
}

export function rpc(
  method: string,
  params: Record<string, unknown> & { _meta?: Record<string, unknown> } = {},
  era: Era = eras[1],
  bearer = token,
  url = "http://127.0.0.1/mcp",
  signal?: AbortSignal,
) {
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  if (bearer) headers.set("authorization", "Bearer " + bearer);
  if (era === eras[1]) {
    params = {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": era,
        "io.modelcontextprotocol/clientInfo": clientInfo,
        "io.modelcontextprotocol/clientCapabilities": {},
        ...params._meta,
      },
    };
    headers.set("MCP-Protocol-Version", era);
    headers.set("Mcp-Method", method);
    if (typeof params.name === "string") headers.set("Mcp-Name", params.name);
  }
  const id = method === "notifications/cancelled" ? {} : { id: 1 };
  const body = JSON.stringify({ jsonrpc: "2.0", ...id, method, params });
  const init = { method: "POST", headers, body, signal: signal ?? null };
  return new Request(url, init);
}

export async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toMatch(/^application\/json\b/);
  const text = await response.text();
  expect(hasSecretPattern(text)).toBe(false);
  return JSON.parse(text) as T;
}

export async function tool(
  response: Response,
  expected?: { era: Era; body: { ok: boolean } },
) {
  const reply = await json<{ result?: CallToolResult }>(response);
  const { result } = reply;
  if (expected) {
    const block = result?.content?.[0];
    const text =
      block?.type === "text" && typeof block.text === "string"
        ? block.text
        : "";
    const metadata =
      expected.era === eras[1]
        ? {
            _meta: {
              "io.modelcontextprotocol/serverInfo": {
                name: "forge-hub",
                version: "0.0.0",
              },
            },
            resultType: "complete",
          }
        : {};
    expect<unknown>(reply).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        structuredContent: expected.body,
        isError: !expected.body.ok,
        content: [{ type: "text", text }],
        ...metadata,
      },
    });
    expect<unknown>(JSON.parse(text) as unknown).toEqual(expected.body);
  }
  if (!result) throw new Error("MCP reply: " + JSON.stringify(reply));
  const body = result.structuredContent as ToolEnvelope<unknown>;
  if (!expected) {
    const text = { type: "text", text: JSON.stringify(body) } as const;
    expect(result.isError).toBe(!body.ok);
    expect(result.content).toEqual([text]);
  }
  return body;
}

export async function negotiate(
  send: (method: string, params?: Record<string, unknown>) => Promise<Response>,
  era: Era,
) {
  const params = { protocolVersion: era, capabilities: {}, clientInfo };
  const legacy = era === eras[0];
  const response = legacy
    ? await send("initialize", params)
    : await send("server/discover");
  const result = legacy
    ? { protocolVersion: era }
    : { supportedVersions: [era] };
  expect(await json(response)).toMatchObject({ result });
}

export function result<T>(body: Awaited<ReturnType<typeof tool>>): T {
  expect(body.ok).toBe(true);
  if (!body.ok) throw new Error(body.error.code);
  return body.result as T;
}

type Send = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<Response>;
export const tools = (send: Send) => async (name: string, args: object) =>
  tool(await send("tools/call", { name, arguments: args }));

export function fixtureRemote(f: BaseFixture, era: Era = eras[1]) {
  const core = createHubCore(f.deps);
  const remote = createRemoteHandler({ ...f, core });
  onFixtureCleanup(async () => {
    await remote.close();
    await core.close();
  });
  expect(
    core.createToken(a.personId, "fixture", hashSecret(token)),
  ).toBeDefined();
  const send: Send = (method, params) =>
    remote.handle(rpc(method, params, era));
  return { core, remote, send, call: tools(send) };
}
