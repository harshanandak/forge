import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listWorkerLogs,
  redactText,
  redactWorkerLogs,
} from "../../cloud/scripts/redact-worker-logs.mjs";

const FAKE_ADMIN = "fake-admin-token-0001";
const FAKE_SEAL = "ZmFrZS1zZWFsLWtleS0wMDAxMjM0NTY3ODkwMTIzNDU";
const FAKE_FORGE_TOKEN =
  "fct_0123456789abcdef.ZmFrZS1mb3JnZS1zZWNyZXQtdG9rZW4tMDAwMTIzNDU2Nzg";
const FAKE_JWT =
  "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyX2Zha2UifQ.ZmFrZS1zaWduYXR1cmUtMDAwMQ";

test("redactText removes tokens, cookies, headers, keys, query secrets and export lines while keeping error context", () => {
  const input = [
    `wrangler dev --local --var ADMIN_TOKEN:${FAKE_ADMIN} --var V3_SEAL_KEY:${FAKE_SEAL}`,
    `  - ADMIN_TOKEN: ${FAKE_ADMIN}`,
    `Authorization: Bearer ${FAKE_FORGE_TOKEN}`,
    `Authorization: Digest username="fake-user", nonce="fake-nonce", response="fake-digest"`,
    `Set-Cookie: forge_session=fake-cookie-value; HttpOnly; Path=/`,
    `Cookie: a=fake-a; b=fake-b`,
    `{"error":{"code":"STORAGE_FAULT"},"access_token":"${FAKE_JWT}","refresh_token":"fake-refresh-123"}`,
    `GET /callback?code=fake-oauth-code&state=fake-oauth-state 302`,
    `{"tables":{"state_records":[{"key":"k1"}]}}`,
    `{"event":"project.internal_error","errorName":"TypeError","code":"AUTH_REVOKED"}`,
    `[wrangler:err] Error: boom on durable object`,
  ].join("\n");
  const out = redactText(input, [FAKE_ADMIN]);
  for (const secret of [
    FAKE_ADMIN,
    FAKE_SEAL,
    FAKE_FORGE_TOKEN,
    FAKE_JWT,
    "fake-user",
    "fake-nonce",
    "fake-digest",
    "fake-cookie-value",
    "fake-a",
    "fake-b",
    "fake-refresh-123",
    "fake-oauth-code",
    "fake-oauth-state",
    "state_records",
  ])
    assert.ok(!out.includes(secret), `leaked ${secret}`);
  assert.ok(out.includes('"errorName":"TypeError"'));
  assert.ok(out.includes('"code":"AUTH_REVOKED"'));
  assert.ok(out.includes('"code":"STORAGE_FAULT"'));
  assert.ok(out.includes("[wrangler:err] Error: boom on durable object"));
  assert.ok(out.includes("[REDACTED_EXPORT_CONTENT]"));
}, 5_000);

test("redactText masks every value in the Wrangler bindings table, on one line, coloured or wrapped", () => {
  const out = redactText(
    [
      "Your Worker has access to the following bindings:",
      "Binding                                        Resource                  Mode",
      `env.ADMIN_TOKEN ("${FAKE_ADMIN}")              Environment Variable      local`,
      `env.V3_SEAL_KEY ("${FAKE_SEAL.slice(0, 37)}...")   Environment Variable      local`,
      `\u001b[37menv.NEW_NAME\u001b[39m (\u001b[2m"fake-coloured-value"\u001b[22m)   Environment Variable   local`,
      "env.PROJECT                Durable Object            local",
      "env.WRAPPED_NAME           Environment Variable      local",
      '  "fake-wrapped-value"',
      "  fake-second-line",
      "",
      "[wrangler:err] Error: boom on durable object",
    ].join("\n"),
  );
  for (const secret of [
    FAKE_ADMIN,
    FAKE_SEAL.slice(0, 12),
    "fake-coloured-value",
    "fake-wrapped-value",
    "fake-second-line",
  ])
    assert.ok(!out.includes(secret), `leaked ${secret}`);
  assert.ok(out.includes("env.ADMIN_TOKEN ([REDACTED])"));
  assert.ok(out.includes("env.PROJECT                Durable Object"));
  assert.ok(out.includes("[wrangler:err] Error: boom on durable object"));
}, 5_000);

test("redactText hides machine paths, with spaces too, and keeps request paths and error context", () => {
  const out = redactText(
    [
      "Error loading /home/ci user/my work/forge/cloud/wrangler.test.jsonc",
      "    at run (file:///home/ci%20user/my%20work/forge/cloud/src/index.ts:12:3)",
      "    at load (file:///opt/toolcache/bun/cli.js:4:1)",
      "cache /usr/local/toolcache/bun and C:\\Users\\someone\\bun.exe",
      "[wrangler:info] GET /p/demo/mcp 200 OK (4ms)",
      "Ready on http://localhost:8787/fixture/ready",
    ].join("\n"),
    [],
    [["/home/ci user/my work/forge", "[checkout]"]],
  );
  for (const hidden of ["ci user", "ci%20user", "toolcache", "someone"])
    assert.ok(!out.includes(hidden), `leaked ${hidden}`);
  assert.ok(out.includes("Error loading [checkout]/cloud/wrangler.test.jsonc"));
  assert.ok(out.includes("cloud/src/index.ts:12:3"));
  assert.ok(out.includes("GET /p/demo/mcp 200 OK"));
  assert.ok(out.includes("http://localhost:8787/fixture/ready"));
}, 5_000);

test("redactWorkerLogs uploads only named log files and skips state dirs and unrelated files", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-redact-"));
  try {
    const outDir = join(root, "worker-logs");
    const testerDir = join(root, "tester-journey");
    const testerState = join(testerDir, "state");
    mkdirSync(testerState, { recursive: true });
    writeFileSync(
      join(root, "wrangler-first.log"),
      `Authorization: Bearer ${FAKE_FORGE_TOKEN}\n`,
    );
    writeFileSync(
      join(root, "oauth-green.log"),
      `Set-Cookie: sid=fake-sid-99\n`,
    );
    writeFileSync(
      join(testerDir, "wrangler-tester.log"),
      `--var ADMIN_TOKEN:${FAKE_ADMIN}\n`,
    );
    mkdirSync(join(root, "two-agent-memory"));
    writeFileSync(
      join(root, "two-agent-memory", "two-agent-worker.log"),
      `Authorization: Bearer ${FAKE_FORGE_TOKEN}\n`,
    );
    writeFileSync(join(root, "conformance-state.json"), FAKE_ADMIN);
    writeFileSync(join(testerState, "db.sqlite"), "binary");
    assert.deepEqual(
      listWorkerLogs(root).map((file) => file.name),
      [
        "oauth-green.log",
        "wrangler-first.log",
        "wrangler-tester.log",
        "two-agent-worker.log",
      ],
    );
    const written = redactWorkerLogs(root, outDir, [FAKE_ADMIN]);
    assert.deepEqual(written, [
      "oauth-green.log",
      "wrangler-first.log",
      "wrangler-tester.log",
      "two-agent-worker.log",
    ]);
    assert.deepEqual(readdirSync(outDir).sort(), [
      "oauth-green.log",
      "two-agent-worker.log",
      "wrangler-first.log",
      "wrangler-tester.log",
    ]);
    assert.ok(
      !readFileSync(join(outDir, "wrangler-first.log"), "utf8").includes(
        FAKE_FORGE_TOKEN,
      ),
    );
    assert.ok(
      !readFileSync(join(outDir, "two-agent-worker.log"), "utf8").includes(
        FAKE_FORGE_TOKEN,
      ),
    );
    assert.ok(
      !readFileSync(join(outDir, "oauth-green.log"), "utf8").includes(
        "fake-sid-99",
      ),
    );
    assert.ok(
      !readFileSync(join(outDir, "wrangler-tester.log"), "utf8").includes(
        FAKE_ADMIN,
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5_000);
