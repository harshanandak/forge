import { test, expect, setDefaultTimeout, afterEach } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveUp } from "../../src/assembly/serve/commands.ts";
import {
  canonicalStartGrant,
  encodeStartGrant,
  type HomeStart,
} from "../../src/contract/home-start.ts";
import type { CloudFetch } from "../../src/ports/cloud-http.ts";
import type { McpCandidate } from "../../src/contract/mcp.ts";
import type { OperationDeclaration } from "../../src/generated/types.ts";
import manifest from "../../src/blocks/serve/forge.block.json" with { type: "json" };
import inputSchema from "../../src/blocks/serve/schemas/up-input.json" with { type: "json" };
import { withoutAgentEnv } from "../support/agent-env.ts";
import { freePort } from "./support.ts";
setDefaultTimeout(30000);
const target: McpCandidate = {
  op: "serve.up",
  admitted: true,
  declaration: manifest.operations[
    "serve.up"
  ] as unknown as OperationDeclaration,
  docs: { title: "serve.up", summary: "Start" },
  inputSchema,
};
const original = process.env.FORGE_HARNESS;
const roots: string[] = [];
afterEach(() => {
  if (original === undefined) delete process.env.FORGE_HARNESS;
  else process.env.FORGE_HARNESS = original;
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
async function fixture(mode = "ok") {
  process.env.FORGE_HARNESS = "codex";
  const root = mkdtempSync(join(tmpdir(), "forge-approved-"));
  roots.push(root);
  const dataDir = join(root, "home"),
    deviceRoot = join(root, "device");
  const origin = "https://example.org",
    project = "sample",
    port = await freePort();
  const pair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const signingPublicKey = (
    await crypto.subtle.exportKey("jwk", pair.publicKey)
  ).x!;
  const lines: string[] = [];
  const controller = new AbortController();
  let action: HomeStart;
  let requests = 0;
  const fetch: CloudFetch = async (url, init) => {
    requests++;
    expect(existsSync(dataDir)).toBe(false);
    if (url.endsWith("loginstart")) {
      const body = JSON.parse(init.body!) as {
        device: string;
        homeStart: HomeStart;
      };
      action = body.homeStart;
      return Response.json({
        ok: true,
        purpose: "forge/home-start/1",
        device_code: "a".repeat(43),
        user_code: "BCDF-GHJK",
        interval: 1,
        expires_in: 60,
        verification_uri: "/device",
        project,
        device: body.device,
        scope: { signingPublicKey },
      });
    }
    if (mode === "cancel") controller.abort();
    if (mode === "offline") throw Error("offline");
    if (mode === "denied" || mode === "expired")
      return Response.json({
        ok: false,
        error: mode === "denied" ? "access_denied" : "expired_token",
      });
    const grant = {
      ...action,
      origin,
      serviceProject: project,
      ownerPrincipalId: "owner",
      ...(mode === "wrong" ? { argsHash: "0".repeat(64) } : {}),
      issuedAt: 1000,
      expiresAt: 61000,
    };
    return Response.json({
      ok: true,
      format: "forge/home-start-grant/1",
      grant: encodeStartGrant(
        grant,
        new Uint8Array(
          await crypto.subtle.sign(
            "Ed25519",
            pair.privateKey,
            canonicalStartGrant(grant),
          ),
        ),
      ),
    });
  };
  const run = (extra: Record<string, unknown> = {}, send = fetch) =>
    serveUp({
      fetch: send,
      progress: (line) => lines.push(line),
      now: () => 2000,
      wait: async () => {},
    })(
      {
        schemaVersion: "forge.invocation/1",
        requestId: "start",
        op: "serve.up",
        input: {
          dataDir,
          project: "workshop",
          host: "127.0.0.1",
          port,
          ...(mode === "local" ? {} : { approve: origin + "/" + project }),
          ...extra,
        },
        caller: "human",
        context: {},
      },
      target,
      { root, stateRoot: root, manifestRoot: root, deviceRoot },
      controller.signal,
    );
  return { run, dataDir, lines, controller, port, requests: () => requests };
}
test("invalid approval flags and an unapproved agent never contact the service or initialize", async () => {
  const f = await fixture();
  for (const [extra, reason] of [
    [{ approve: undefined }, "outside an agent"],
    [{ host: "localhost" }, "--host"],
    [{ port: 0 }, "--port"],
    [{ background: true }, "--background"],
  ] as const)
    await expect(f.run(extra)).rejects.toThrow(reason);
  expect(f.requests()).toBe(0);
  expect(existsSync(f.dataDir)).toBe(false);
});
for (const mode of ["cancel", "offline", "denied", "expired", "wrong"]) {
  test("no Home or pin after " + mode, async () => {
    const f = await fixture(mode);
    await expect(f.run()).rejects.toThrow(/Home was not started|cancelled/);
    expect(existsSync(f.dataDir)).toBe(false);
    expect(f.lines.join(" ")).not.toContain("Pinned Forge owner");
  });
}
test("a person who requests approval still needs it", async () => {
  const f = await fixture("denied");
  await expect(withoutAgentEnv(() => f.run())).rejects.toThrow("denied");
  expect(existsSync(f.dataDir)).toBe(false);
});
for (const mode of ["local", "approved"])
  test(mode + " start reaches the listening Home", async () => {
    const f = await fixture(mode);
    const running = mode === "local" ? withoutAgentEnv(() => f.run()) : f.run();
    try {
      await Promise.race([
        running.then(() => {
          throw Error("stopped early");
        }),
        (async () => {
          for (let i = 0; i < 100; i++) {
            await Bun.sleep(100);
            if (!existsSync(f.dataDir)) continue;
            const response = await fetch(
              "http://127.0.0.1:" + f.port + "/healthz",
            ).catch(() => undefined);
            if (response?.ok) return;
          }
          throw Error("Home did not listen");
        })(),
      ]);
      if (mode === "local") expect(f.requests()).toBe(0);
      else
        expect(f.lines.join("\n")).toMatch(
          /First approval:.*example.org\.[\s\S]*\/device\?code=[\s\S]*[a-f0-9]{64}/,
        );
    } finally {
      f.controller.abort();
      await running;
    }
  });
