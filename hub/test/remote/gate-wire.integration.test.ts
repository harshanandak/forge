import { expect } from "bun:test";
import { HOOK_PATHS } from "../../src/contract/hooks.ts";
import {
  eras,
  json,
  key,
  remoteTest,
  request,
  rpc,
  rpcRequest,
  token,
} from "./fixtures.ts";

const check = remoteTest(30_000);
const authOnly = ["findToken", "person"];
const invalid = { ok: false, error: { code: "INPUT_INVALID", pointer: "" } };

check("Gate A5 hook errors omit unexpected property names", async (f) => {
  for (const property of [token, key]) {
    const response = await f.handler.handle(
      request(
        HOOK_PATHS.mode,
        {
          host: "claude",
          hostSessionId: "s1",
          [property]: true,
        },
        key,
      ),
    );
    expect(response.status).toBe(400);
    const body = await response.text();
    expect(body.includes(property)).toBe(false);
    expect(json(body)).toMatchObject(invalid);
  }
  expect(f.names()).toEqual(["findHostKey", "person", "findHostKey", "person"]);
  expect(f.log.fields).toEqual([]);
});

for (const era of eras) {
  check(
    "Gate M2 MCP errors omit unexpected property names in " + era,
    async (f) => {
      for (const property of [token, key]) {
        const { tool } = await rpc(
          (req) => f.handler.handle(req),
          "hello",
          {
            host: "other",
            [property]: true,
          },
          era,
        );
        expect(JSON.stringify(tool).includes(property)).toBe(false);
        expect(tool.structuredContent).toMatchObject(invalid);
        expect(json(tool.content[0]?.text ?? "")).toEqual(
          tool.structuredContent,
        );
      }
      expect(f.names()).toEqual([...authOnly, ...authOnly]);
      expect(f.log.fields).toEqual([]);
    },
  );

  check("Gate M1 raw own prototype key is refused in " + era, async (f) => {
    const args = json<Record<string, unknown>>(
      '{"host":"other","__proto__":null}',
    );
    expect(Object.hasOwn(args, "__proto__")).toBe(true);
    const { status, tool } = await rpc(f.handle, "hello", args, era);
    expect(status).toBe(200);
    expect(tool).toMatchObject({ isError: true, structuredContent: invalid });
    expect(json(tool.content[0]?.text ?? "")).toEqual(tool.structuredContent);
    expect(f.names()).toEqual(authOnly);
  });

  check("Gate M6 tools list returns a JSON response in " + era, async (f) => {
    const response = await f.handle(rpcRequest("tools/list", {}, era));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(
      /^application\/json\b/,
    );
    const listing = json<{ id: number; result: { tools: unknown } }>(
      await response.text(),
    );
    expect(listing.id).toBe(1);
    expect(Array.isArray(listing.result.tools)).toBe(true);
    expect(f.names()).toEqual(authOnly);
  });
}
