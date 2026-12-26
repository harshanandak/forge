import { expect, test } from "bun:test";
import { Project, ADMIN_ROUTES } from "../../cloud/src/project.ts";
import type { DurableStorage, DurableSocket } from "../../cloud/src/store.ts";

const routes = new Set([
  ...ADMIN_ROUTES,
  ..."mcp commands command issue/create issue/update claim renew release holder memory decisions blocks/register head catalog invoke hold export provision restore restore/verify promote resume upgrade dump state approval import devices revoke portallist portalrevoke loginstart login invites invites/revoke members members/revoke feedback report test-v3 sync checkpoint rewrap status".split(
    " ",
  ),
]);

test("reserved object refuses every project route, sockets and alarms even after settings disappear", async () => {
  const storage = new Proxy({} as DurableStorage, {
    get() {
      throw new Error("storage opened");
    },
  });
  const id = { name: "~local", toString: () => "opaque" };
  const project = new Project({ id, storage });
  for (const route of routes)
    for (const method of ["GET", "POST"]) {
      for (const name of ["ordinary", "~local"]) {
        const response = await project.fetch(
          new Request(`https://example.org/p/${name}/${route}`, { method }),
        );
        expect(response.status).toBe(404);
        expect(await response.text()).toBe("");
      }
    }
  await project.alarm();
  project.webSocketMessage({} as DurableSocket, "ping");
}, 5000);

import { Mirror, readMirror } from "../../cloud/src/mirror/index.ts";
import { testIdentityVerifier } from "../contract/lib/identity-verifier.ts";
import { isProjectName } from "../../cloud/src/project-name.ts";
import { REPORT_ROUTE } from "../../cloud/src/report-app.ts";

const pin = {
  name: "~local",
  issuer: "https://login.example.org",
  subject: "person",
  source: "11111111-1111-4111-8111-111111111111",
};
const claims = {
  issuer: pin.issuer,
  subject: pin.subject,
  audience: "web",
  authenticatedAt: 0,
  expiresAt: Date.now() + 60000,
};
async function login(
  changes: Partial<typeof claims> & { agent?: { id: string } } = {},
) {
  const proof = await testIdentityVerifier(
    new Map([["proof", { ...claims, ...changes }]]),
  ).verify("proof", "web", Date.now());
  if (!proof.ok) throw new Error("fixture");
  return proof.identity;
}
function fixture(rows: unknown = [pin]) {
  const calls: Request[] = [];
  const id = { name: pin.name, toString: () => pin.name };
  const env = {
    FORGE_MIRRORS: rows,
    CLERK_ISSUER: pin.issuer,
    CLERK_CLIENT_ID: "web",
    MIRROR_INTERNAL_KEY: "x".repeat(32),
    MIRRORS: {
      idFromName: (name: string) => ({ name, toString: () => name }),
      get: () => ({
        async fetch(request: Request): Promise<Response> {
          calls.push(
            new Request(request.url, {
              method: request.method,
              body: await request.clone().text(),
            }),
          );
          return object.fetch(request);
        },
      }),
    },
  };
  const object = new Mirror({ id }, env);
  return { env, object, calls };
}
test("only a live verified human login matching both pins reaches the private binding", async () => {
  const { env, object, calls } = fixture();
  const reader = await login();
  for (const caller of [
    { ...reader },
    await login({ subject: "owner" }),
    await login({ issuer: "https://other.example.org" }),
    await login({ agent: { id: "agent" } }),
  ]) {
    const response = await readMirror(env, pin.name, caller);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  }
  expect((await readMirror(env, "~missing", reader)).status).toBe(404);
  expect(calls).toHaveLength(0);
  expect((await readMirror(env, pin.name, reader)).status).toBe(503);
  const signed = calls[0]!;
  const changed = fixture([{ ...pin, subject: "other" }]);
  expect((await changed.object.fetch(signed)).status).toBe(404);
  for (const route of ["read", ...routes]) {
    const result = await object.fetch(
      new Request("https://mirror.internal/" + route, {
        method: "POST",
        headers: { "X-Forge-Owner": "true", Authorization: "Bearer admin" },
        body: JSON.stringify(reader),
      }),
    );
    expect(result.status).toBe(404);
    expect(await result.text()).toBe("");
  }
  expect(
    await (
      await object.fetch(
        new Request("https://mirror.internal/publish", { method: "POST" }),
      )
    ).text(),
  ).toBe("publisher not configured");
}, 5000);
test("one malformed or duplicate entry disables the entire mirror registry", async () => {
  const reader = await login();
  expect(isProjectName(pin.name)).toBe(false);
  for (const rows of [
    null,
    "",
    {},
    [pin, null],
    [pin, pin],
    [pin, { ...pin, name: "~LOCAL" }],
    [pin, { ...pin, name: "ordinary" }],
    [pin, { ...pin, name: "~other", source: "bad" }],
    [pin, { ...pin, name: "~other", role: "owner" }],
    [pin, { ...pin, name: "~other", subject: "" }],
  ]) {
    const { env, calls } = fixture(rows);
    expect((await readMirror(env, pin.name, reader)).status).toBe(404);
    expect(calls).toHaveLength(0);
  }
}, 5000);
test("internal report, unified MCP and all command handlers stop before storage", async () => {
  const id = { name: pin.name, toString: () => "opaque" };
  const project = new Project({ id, storage: {} as DurableStorage });
  const source = await Bun.file(
    new URL("../../cloud/src/v3-commands.ts", import.meta.url),
  ).text();
  const ops = Array.from(
    source.matchAll(/^ {2}"([\w.-]+)": \{/gm),
    (m) => m[1],
  );
  expect(ops).toContain("cloud.block-register");
  for (const path of [
    REPORT_ROUTE,
    "/mcp",
    "/p/~local/mcp",
    "/p/~local/command",
    "/p/~local/feedback-bucket",
  ]) {
    for (const op of ops) {
      const response = await project.fetch(
        new Request("https://example.org" + path, {
          method: "POST",
          body: JSON.stringify({ op, project: pin.name }),
        }),
      );
      expect(response.status).toBe(404);
    }
  }
}, 5000);

test("reserved paths cannot open an ordinary project through any dispatch arm", async () => {
  const source = await Bun.file(
    new URL("../../cloud/src/project.ts", import.meta.url),
  ).text();
  const names = new Set(routes);
  for (const match of source.matchAll(
    /\b(?:subroute|route|routeName) === "([^"]+)"/g,
  ))
    names.add(match[1]!);
  const project = new Project({ storage: {} as DurableStorage });
  for (const name of ["~local", "%7Elocal"])
    for (const route of names) {
      const result = await project.fetch(
        new Request(`https://example.org/p/${name}/${route}`, {
          method: "POST",
        }),
      );
      expect(result.status).toBe(404);
      expect(await result.text()).toBe("");
    }
}, 5000);
