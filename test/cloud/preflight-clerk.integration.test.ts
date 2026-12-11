import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const STUB = `import { appendFileSync } from "node:fs";
const a = process.argv.slice(2);
appendFileSync(process.env.STUB_LOG, a[0] + " " + a[1] + "\\n");
if (a[0] === "secret") console.log(JSON.stringify(process.env.STUB_SECRETS.split(",").filter(Boolean).map((name) => ({ name }))));
else if (a[0] === "kv") console.log(JSON.stringify([{ id: "fedcba9876543210fedcba9876543210" }]));
else process.exit(1);
`;

function configText(vars: Record<string, string>): string {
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
  ];
  for (const [from, to] of replacements) text = text.replaceAll(from, to);
  const lines = Object.entries(vars)
    .map(([name, value]) => `    "${name}": "${value}",\n`)
    .join("");
  return text.replace('"vars": {\n', () => `"vars": {\n${lines}`);
}

function runPreflight(
  vars: Record<string, string>,
  secrets: string,
): { status: number; output: string; calls: string } {
  const dir = mkdtempSync(join(tmpdir(), "forge-preflight-"));
  try {
    const config = join(dir, "wrangler.test.jsonc");
    const stub = join(dir, "stub.mjs");
    const log = join(dir, "stub.log");
    writeFileSync(config, configText(vars));
    writeFileSync(stub, STUB);
    writeFileSync(log, "");
    const run = spawnSync(
      process.execPath,
      [join(ROOT, "cloud/scripts/preflight.mjs"), "--config", config],
      {
        encoding: "utf8",
        cwd: join(ROOT, "cloud"),
        env: {
          ...process.env,
          FORGE_WRANGLER: stub,
          STUB_LOG: log,
          STUB_SECRETS: secrets,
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

const VALID_KEY = `pk_test_${btoa("clerk.ci.test$").replaceAll("=", "")}`;
const BASE_SECRETS = "DEVICE_LOGIN_HMAC_KEY,ADMIN_TOKEN";

test("preflight refuses a publishable key without the secret", () => {
  const run = runPreflight({ CLERK_PUBLISHABLE_KEY: VALID_KEY }, BASE_SECRETS);
  expect(run.status).not.toBe(0);
  expect(run.output).toContain(
    "CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY must be set together",
  );
}, 30_000);

test("preflight refuses the secret without a publishable key", () => {
  const run = runPreflight({}, `${BASE_SECRETS},CLERK_SECRET_KEY`);
  expect(run.status).not.toBe(0);
  expect(run.output).toContain(
    "CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY must be set together",
  );
}, 30_000);

test("preflight passes with both keys set", () => {
  const run = runPreflight(
    { CLERK_PUBLISHABLE_KEY: VALID_KEY },
    `${BASE_SECRETS},CLERK_SECRET_KEY`,
  );
  expect(run.output).not.toContain("Refused");
  expect(run.status).toBe(0);
}, 30_000);

test("preflight refuses a malformed publishable key locally", () => {
  const run = runPreflight(
    { CLERK_PUBLISHABLE_KEY: "pk_test_garbage" },
    `${BASE_SECRETS},CLERK_SECRET_KEY`,
  );
  expect(run.status).not.toBe(0);
  expect(run.output).toContain(
    "var CLERK_PUBLISHABLE_KEY is missing, a placeholder or invalid",
  );
  expect(run.calls).toBe("");
}, 30_000);

test("preflight passes with an absolute https poppy browser session endpoint", () => {
  const run = runPreflight(
    {
      POPPY_BROWSER_SESSION_ENDPOINT:
        "https://clerk.ci.test/v1/poppy/browser_sessions",
    },
    BASE_SECRETS,
  );
  expect(run.output).not.toContain("Refused");
  expect(run.status).toBe(0);
}, 30_000);

test("preflight refuses a non-https poppy browser session endpoint locally", () => {
  for (const value of [
    "http://clerk.ci.test/v1/poppy/browser_sessions",
    "https:clerk.ci.test/v1/poppy/browser_sessions",
    "https:/clerk.ci.test/v1/poppy/browser_sessions",
    "https://clerk.ci.test/v1/poppy/browser_sessions?",
    "https://clerk.ci.test/v1/poppy/browser_sessions#",
    "https://clerk.ci.test",
    "not-a-url",
    "/v1/poppy/browser_sessions",
    "",
  ]) {
    const run = runPreflight(
      { POPPY_BROWSER_SESSION_ENDPOINT: value },
      BASE_SECRETS,
    );
    expect(run.status).not.toBe(0);
    expect(run.output).toContain(
      "var POPPY_BROWSER_SESSION_ENDPOINT is missing, a placeholder or invalid",
    );
    expect(run.calls).toBe("");
  }
}, 30_000);

function mergePolicyFor(project: string, repositoryId = 42) {
  return {
    project,
    repositoryId,
    baseBranch: "main",
    version: "1",
    producer: {
      repositoryId,
      appId: 7,
      workflowId: 9,
      workflowPath: ".github/workflows/ci.yml",
      workflowDigest: "a".repeat(64),
    },
    requiredChecks: ["ci"],
  };
}
const policiesVar = (value: unknown) =>
  JSON.stringify(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"');

test("preflight passes with per-project merge policies for admitted projects", () => {
  const run = runPreflight(
    {
      FORGE_V3_PROJECTS: "ci-project,other-project",
      FORGE_MERGE_POLICIES: policiesVar({
        "ci-project": mergePolicyFor("ci-project"),
        "other-project": mergePolicyFor("other-project", 43),
      }),
    },
    `${BASE_SECRETS},V3_SEAL_KEY`,
  );
  expect(run.output).not.toContain("Refused");
  expect(run.status).toBe(0);
}, 30_000);

test("preflight refuses malformed or unadmitted merge policies locally", () => {
  for (const value of [
    "{invalid",
    policiesVar({ gamma: mergePolicyFor("gamma") }),
    policiesVar({ "ci-project": mergePolicyFor("other-project") }),
    policiesVar({ "ci-project": mergePolicyFor("ci-project", 43) }),
  ]) {
    const run = runPreflight(
      {
        FORGE_V3_PROJECTS: "ci-project,other-project",
        FORGE_MERGE_POLICIES: value,
      },
      BASE_SECRETS,
    );
    expect(run.status).not.toBe(0);
    expect(run.output).toContain("var FORGE_MERGE_POLICIES is invalid");
    expect(run.calls).toBe("");
  }
}, 30_000);

test("preflight refuses the secret key as a plaintext var", () => {
  const run = runPreflight(
    { CLERK_SECRET_KEY: "sk_test_whatever" },
    `${BASE_SECRETS},CLERK_SECRET_KEY`,
  );
  expect(run.status).not.toBe(0);
  expect(run.output).toContain(
    "CLERK_SECRET_KEY is a secret and must not be a var",
  );
  expect(run.calls).toBe("");
}, 30_000);
