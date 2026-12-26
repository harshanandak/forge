import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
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

const hex = randomBytes(8).toString("hex");
const secret = Buffer.alloc(32, 0xa5).toString("base64url");
const FAKE_TOKENS = ["fct", "fpt"].map((kind) => `${kind}_${hex}.${secret}`);
const fakeJwt = [`eyJ${hex}`, hex, secret].join(".");

test("redactText removes a token joined to the text before it", () => {
  for (const token of [...FAKE_TOKENS, fakeJwt])
    for (const before of ["x", "7", "_", "-", " "])
      assert.equal(
        redactText(`sent${before}${token} ok`),
        `sent${before}[REDACTED] ok`,
      );
}, 5_000);

test("redactText removes a labelled value whose label is joined to a token", () => {
  for (const token of [...FAKE_TOKENS, fakeJwt])
    for (const label of ["_password=", "password=", "-secret: ", "_token="])
      for (const value of ["fake!value", '"fake value"']) {
        const out = redactText(`sent ${token}${label}${value} ok`);
        assert.match(out, /^sent \[REDACTED\][:=] ?"\[REDACTED\]" ok$/);
      }
}, 5_000);

test("redactText removes a token whole when another token is joined to it", () => {
  const tokens = [...FAKE_TOKENS, fakeJwt];
  for (const first of tokens)
    for (const second of tokens) {
      const out = redactText(`sent ${first}${second} ok`);
      assert.ok(!out.includes(hex) && !out.includes(secret), out);
      assert.match(out, /^sent .*\[REDACTED\] ok$/);
    }
}, 5_000);

test("redactText removes header values when the header name is joined to other text", () => {
  for (const before of ["x_", `${FAKE_TOKENS[0]}_`])
    for (const header of [
      'authorization: Digest username="fake-user", nonce="fake-nonce"',
      "cookie: a=fake-a; b=fake-b",
      "bearer fake-bearer-value",
    ]) {
      const out = redactText(`${before}${header}`);
      assert.ok(!out.includes("fake-"), out);
      assert.ok(!out.includes(secret), out);
    }
}, 5_000);

test("redactText leaves ordinary log lines, ids and hashes unchanged", () => {
  for (const line of [
    `{"event":"project.internal_error","errorName":"TypeError","code":"AUTH_REVOKED"}`,
    "[wrangler:err] Error: boom on durable object",
    "[wrangler:info] GET /p/demo/mcp 200 OK (4ms)",
    "Ready on http://localhost:8787/fixture/ready",
    "env.PROJECT                Durable Object            local",
    `commit ${hex}${hex} built index-${hex}.bundle.js`,
    `device fct_${hex} publisher fpt_${hex} revoked`,
  ])
    assert.equal(redactText(line), line);
}, 5_000);

test("redactText removes labelled secrets joined to a bearer token", () => {
  const exact = redactText("Bearer aaaaaaaaaaaa_password=abc!rest");
  assert.ok(!exact.includes("aaaaaaaaaaaa"), exact);
  assert.ok(!exact.includes("abc"), exact);
  assert.ok(!exact.includes("rest"), exact);
  assert.ok(exact.includes("[REDACTED]"), exact);

  const joinedCases = [
    "Bearer aaaaaaaaaaaa_password=abc!rest",
    "Bearer aaaaaaaaaaaapassword=abc!rest",
    "Bearer aaaaaaaaaaaa_token:abc!rest",
    "Bearer aaaaaaaaaaaa-secret: abc!rest",
    'Bearer aaaaaaaaaaaa_x-api-key="abc def!rest"',
    'Bearer aaaaaaaaaaaa_client_secret: "abc def!rest"',
    "Bearer aaaaaaaaaaaa_ADMIN_TOKEN='abc def!rest'",
    'Bearer aaaaaaaaaaaa_CLOUD_KEK_V1 = "abc!rest"',
    "Bearer aaaaaaaaaaaa_x-forge-token=abc!rest",
    "Bearer aaaaaaaaaaaa_session_token:abc!rest",
  ];
  for (const input of joinedCases) {
    const out = redactText(`sent ${input} ok`);
    for (const fragment of ["aaaaaaaaaaaa", "abc", "def", "rest"])
      assert.ok(!out.includes(fragment), `${input} -> ${out}`);
    assert.ok(out.startsWith("sent Bearer "), `${input} -> ${out}`);
    assert.ok(out.endsWith(" ok"), `${input} -> ${out}`);
  }

  for (const headerJoined of [
    "Bearer aaaaaaaaaaaa_authorization=abc!rest",
    "Bearer aaaaaaaaaaaa_set-cookie:abc!rest",
  ]) {
    const out = redactText(`sent ${headerJoined} ok`);
    for (const fragment of ["aaaaaaaaaaaa", "abc", "rest"])
      assert.ok(!out.includes(fragment), `${headerJoined} -> ${out}`);
    assert.ok(out.startsWith("sent Bearer "), `${headerJoined} -> ${out}`);
    assert.ok(out.includes("[REDACTED]"), `${headerJoined} -> ${out}`);
  }

  for (const reverse of [
    "token=Bearer aaaaaaaaaaaa1234 ok",
    "x-forge-token: Bearer aaaaaaaaaaaa1234 ok",
    "--var FORGE_TOKEN=Bearer aaaaaaaaaaaa1234 ok",
  ]) {
    const out = redactText(reverse);
    assert.ok(!out.includes("aaaaaaaaaaaa1234"), `${reverse} -> ${out}`);
    assert.ok(out.endsWith(" ok"), `${reverse} -> ${out}`);
  }
}, 5_000);

test("redactText still redacts ordinary bearer tokens including padding and trailing text", () => {
  assert.equal(redactText("Bearer fakebearervalue01"), "Bearer [REDACTED]");
  assert.equal(
    redactText("Bearer ZmFrZS1iZWFyZXItdG9rZW4="),
    "Bearer [REDACTED]",
  );
  assert.equal(
    redactText("Bearer ZmFrZS1iZWFyZXItdG9rZW4=="),
    "Bearer [REDACTED]",
  );
  assert.equal(
    redactText("sent Bearer ZmFrZS1iZWFyZXItdG9rZW4== after token"),
    "sent Bearer [REDACTED] after token",
  );
  assert.equal(
    redactText('{"msg":"Bearer ZmFrZS1iZWFyZXItdG9rZW4==","status":"ok"}'),
    '{"msg":"Bearer [REDACTED]","status":"ok"}',
  );
}, 5_000);

test("redactText leaves ordinary bearer-adjacent log lines unchanged", () => {
  for (const line of [
    "Bearer short",
    "bearer ok",
    "[wrangler:info] POST /p/demo/events 201 Created (12ms)",
    "worker ready status=200 retries=0",
    "user bearer_count=42 elapsed=15ms",
  ])
    assert.equal(redactText(line), line);
}, 5_000);

test("redactText finishes on a long line without a match", () => {
  const longPlain = "a".repeat(100_000);
  assert.equal(redactText(longPlain), longPlain);
  const longBearerPrefix = "bearer short ".repeat(8_000);
  assert.equal(redactText(longBearerPrefix), longBearerPrefix);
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
