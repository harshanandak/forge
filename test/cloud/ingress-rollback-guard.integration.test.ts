import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, mock, test } from "bun:test";
import {
  checkIngressFormat,
  MIN_FORMAT_VAR,
  WORKER_FORMAT_VERSION,
} from "../../cloud/src/format-guard.ts";
import { createWorker } from "../../cloud/src/worker.ts";

await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { default: deployedEntry } = await import("../../cloud/entry.ts");
const { createConfiguredWorker } =
  await import("../../cloud/src/adapters/workers-oauth/compose.ts");

const ORIGIN = "https://worker.example";
const ROOT = join(import.meta.dir, "../..");

test("checkIngressFormat accepts omitted, empty and supported versions and rejects higher or malformed values", () => {
  expect(checkIngressFormat({})).toEqual({
    ok: true,
    requiredVersion: undefined,
  });
  expect(checkIngressFormat({ [MIN_FORMAT_VAR]: "" })).toEqual({
    ok: true,
    requiredVersion: undefined,
  });
  expect(
    checkIngressFormat({ [MIN_FORMAT_VAR]: String(WORKER_FORMAT_VERSION) }),
  ).toEqual({
    ok: true,
    requiredVersion: WORKER_FORMAT_VERSION,
  });
  expect(
    checkIngressFormat({ [MIN_FORMAT_VAR]: WORKER_FORMAT_VERSION }),
  ).toEqual({
    ok: true,
    requiredVersion: WORKER_FORMAT_VERSION,
  });
  expect(
    checkIngressFormat({
      [MIN_FORMAT_VAR]: String(WORKER_FORMAT_VERSION + 1),
    }),
  ).toMatchObject({
    ok: false,
    reason: "binary_too_old",
  });
  expect(
    checkIngressFormat({
      [MIN_FORMAT_VAR]: WORKER_FORMAT_VERSION + 1,
    }),
  ).toMatchObject({
    ok: false,
    reason: "binary_too_old",
  });
  for (const bad of [
    "0",
    "-1",
    "01",
    "1.5",
    " 1",
    "1 ",
    "abc",
    "9999999999",
    0,
    -1,
    1.5,
    1_000_000_000,
    Number.NaN,
    true,
    null,
    {},
  ])
    expect(checkIngressFormat({ [MIN_FORMAT_VAR]: bad })).toMatchObject({
      ok: false,
      reason: "invalid_config",
    });
}, 10_000);

test("Worker ingress holds every route unavailable before any Durable Object, MCP or auth call when binary is older than required format", async () => {
  let objectCalls = 0;
  let mcpCalls = 0;
  let authCalls = 0;
  const worker = createWorker(
    {
      route: () => {
        authCalls += 1;
        return Promise.resolve(new Response("ok"));
      },
      authorize: () => {
        authCalls += 1;
        return Promise.reject(new Error("unused"));
      },
    } as never,
    undefined,
    false,
    () => ({
      verify: () => {
        mcpCalls += 1;
        return Promise.resolve({ kind: "invalid_token" as const });
      },
    }),
  );
  const baseEnv = {
    ADMIN_TOKEN: "fixture-admin",
    FORGE_CLOUD_PROJECT: "a",
    POPPY_BROWSER_SESSION_ENDPOINT: "https://poppy.example/session",
    CLERK_PUBLISHABLE_KEY: `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`,
    CLERK_SECRET_KEY: "sk_test_fixture",
    CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
    PROJECTS: {
      idFromName: (name: string) => {
        objectCalls += 1;
        return name;
      },
      get: () => {
        objectCalls += 1;
        return {
          fetch: () => Promise.resolve(new Response("unexpected")),
        };
      },
    },
  };
  const admin = "Bearer fixture-admin";
  const publisher = `Bearer fpt_${"0".repeat(16)}.${"A".repeat(43)}`;
  const routes: readonly (readonly [string, string, boolean, string?])[] = [
    ["POST", "/p/a/command", false],
    ["POST", "/p/a/state/read", true],
    ["POST", "/p/a/claim", false],
    ["GET", "/p/a/sync", false],
    ["GET", "/p/a/status", false],
    ["POST", "/p/a/export", false],
    ["POST", "/p/a/loginstart", false],
    ["GET", "/device", false],
    ["GET", "/login", false],
    ["POST", "/login", false],
    ["GET", "/login/callback", false],
    ["GET", "/invite", false],
    ["POST", "/invite", false],
    ["GET", "/invite/callback", false],
    ["GET", "/authorize", false],
    ["POST", "/mcp", false],
    ["POST", "/p/a/mcp", false],
    ["GET", "/.well-known/poppy.json", false],
    ["GET", "/p/a/inventory", false, publisher],
    ["GET", "/p/a/inventory", false, ""],
    ["GET", "/p/a/inventory", false],
    ["POST", "/p/a/inventory", false, publisher],
    ["GET", "/p/unadmitted/inventory", false, publisher],
    ["POST", "/p/a/apply", false, publisher],
    ["POST", "/p/a/apply", false, ""],
    ["POST", "/p/a/apply", false],
    ["GET", "/p/a/apply", false, publisher],
    ["POST", "/p/unadmitted/apply", false, publisher],
  ];
  const configured = createConfiguredWorker(
    () => {
      authCalls += 1;
      return Promise.resolve(new Response("unexpected"));
    },
    {
      clerkMcp: () => ({
        verify: () => {
          mcpCalls += 1;
          return Promise.resolve({ kind: "invalid_token" as const });
        },
      }),
    },
  );
  const entrypoints = [worker, deployedEntry, configured] as const;
  for (const [minFormat, expectedMessage] of [
    [
      String(WORKER_FORMAT_VERSION + 1),
      "Cloud Worker binary is older than the required format version",
    ],
    [
      WORKER_FORMAT_VERSION + 1,
      "Cloud Worker binary is older than the required format version",
    ],
    ["not-a-number", "Cloud Worker format guard configuration is invalid"],
  ] as const) {
    const env = { ...baseEnv, [MIN_FORMAT_VAR]: minFormat };
    for (const target of entrypoints) {
      for (const [method, path, isState, authorization = admin] of routes) {
        const response = await target.fetch(
          new Request(`${ORIGIN}${path}`, {
            method,
            headers: authorization ? { Authorization: authorization } : {},
            ...(method === "POST" ? { body: "{}" } : {}),
          }),
          env,
        );
        expect(response.status).toBe(503);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        const body = (await response.json()) as Record<string, unknown>;
        expect(body).toMatchObject({
          ok: false,
          ...(isState ? { status: "FAIL" } : {}),
          error: {
            code: "UNAVAILABLE",
            message: expectedMessage,
            retry: "safe",
          },
        });
      }
    }
  }
  expect(objectCalls).toBe(0);
  expect(mcpCalls).toBe(0);
  expect(authCalls).toBe(0);
}, 15_000);

const STUB = `import { appendFileSync } from "node:fs";
const a = process.argv.slice(2);
appendFileSync(process.env.STUB_LOG, a[0] + " " + a[1] + "\\n");
if (a[0] === "secret") console.log(JSON.stringify(process.env.STUB_SECRETS.split(",").filter(Boolean).map((name) => ({ name }))));
else if (a[0] === "kv") console.log(JSON.stringify([{ id: "fedcba9876543210fedcba9876543210" }]));
else process.exit(1);
`;

function runPreflight(minFormat?: string): {
  readonly status: number;
  readonly output: string;
  readonly calls: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "forge-format-preflight-"));
  try {
    let text = readFileSync(join(ROOT, "cloud/wrangler.example.jsonc"), "utf8");
    const replacements: readonly (readonly [string, string])[] = [
      ["<account-id>", "0123456789abcdef0123456789abcdef"],
      ["<kv-namespace-id>", "fedcba9876543210fedcba9876543210"],
      ["<worker-name>", "forge-cloud-ci"],
      ["<clerk-frontend-api-url>", "https://clerk.ci.test"],
      ["<clerk-client-id>", "ci-client"],
      ["<worker-origin>", "https://forge-cloud-ci.ci.test"],
      ["<owner-subject>", "user_CI1"],
      ["<project-name>", "ci-project"],
      ["<id-prefix>", "ci"],
      ["<admitted-repository-id>", "42"],
      ["<owner>/<repo>", "acme/ci-project"],
      ["<github-app-id>", "12345"],
      ["<github-installation-id>", "67890"],
      ["<base-branch>", "main"],
      ["<policy-version>", "1"],
      ["<producer-app-id>", "15368"],
      ["<workflow-id>", "99"],
      ["<workflow-file>", "ci"],
      ["<workflow-sha256>", "a".repeat(64)],
      ["<required-check-name>", "CI Gate"],
    ];
    for (const [from, to] of replacements) text = text.replaceAll(from, to);
    if (minFormat !== undefined)
      text = text.replace(
        '"vars": {\n',
        () => `"vars": {\n    "${MIN_FORMAT_VAR}": "${minFormat}",\n`,
      );
    const config = join(dir, "wrangler.test.jsonc");
    const stub = join(dir, "stub.mjs");
    const log = join(dir, "stub.log");
    writeFileSync(config, text);
    writeFileSync(stub, STUB);
    writeFileSync(log, "");
    const run = spawnSync(
      process.execPath,
      [join(ROOT, "cloud/scripts/preflight.mjs"), "--config", config],
      {
        encoding: "utf8",
        cwd: join(ROOT, "cloud"),
        windowsHide: true,
        env: {
          ...process.env,
          FORGE_WRANGLER: stub,
          STUB_LOG: log,
          STUB_SECRETS:
            "DEVICE_LOGIN_HMAC_KEY,ADMIN_TOKEN,GITHUB_APP_PRIVATE_KEY",
          WRANGLER_SEND_METRICS: "false",
        },
      },
    );
    return {
      status: run.status ?? 1,
      output: `${run.stdout ?? ""}${run.stderr ?? ""}`,
      calls: readFileSync(log, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("preflight refuses deploying a Worker older than FORGE_CLOUD_MIN_FORMAT_VERSION without invoking wrangler", () => {
  const ok = runPreflight(String(WORKER_FORMAT_VERSION));
  expect(ok.status).toBe(0);
  const older = runPreflight(String(WORKER_FORMAT_VERSION + 1));
  expect(older.status).not.toBe(0);
  expect(older.output).toContain(
    "FORGE_CLOUD_MIN_FORMAT_VERSION exceeds this Worker binary format version",
  );
  expect(older.calls).toBe("");
  const bad = runPreflight("0");
  expect(bad.status).not.toBe(0);
  expect(bad.output).toContain("var FORGE_CLOUD_MIN_FORMAT_VERSION is invalid");
  expect(bad.calls).toBe("");
}, 30_000);
