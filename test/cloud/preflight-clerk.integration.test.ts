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
    ["<owner>/<repo>", vars.GITHUB_REPOSITORY ?? "acme/ci-project"],
  ];
  for (const [from, to] of replacements) text = text.replaceAll(from, to);
  const lines = Object.entries(vars)
    .filter(([name]) => name !== "GITHUB_REPOSITORY")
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

test("preflight refuses an unadmitted project or invalid prefix in the id prefix list", () => {
  const good = runPreflight(
    { FORGE_CLOUD_ID_PREFIXES: "ci-project=side" },
    BASE_SECRETS,
  );
  expect(good.output).not.toContain("Refused");
  expect(good.status).toBe(0);
  for (const bad of ["unknown=side", "ci-project=Not Valid", "ci-project"]) {
    const run = runPreflight({ FORGE_CLOUD_ID_PREFIXES: bad }, BASE_SECRETS);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain("var FORGE_CLOUD_ID_PREFIXES is");
    expect(run.calls).toBe("");
  }
}, 30_000);

function mergePolicyFor(
  project: string,
  repositoryId = 42,
  repository?: string,
) {
  return {
    project,
    ...(repository === undefined ? {} : { repository }),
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
const escapeVar = (raw: string) =>
  raw.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
const policiesVar = (value: unknown) => escapeVar(JSON.stringify(value));

test("preflight passes with per-project merge policies for admitted projects", () => {
  const run = runPreflight(
    {
      FORGE_V3_PROJECTS: "ci-project,other-project",
      FORGE_MERGE_POLICIES: policiesVar({
        "ci-project": mergePolicyFor("ci-project", 42, "acme/ci-project"),
        "other-project": mergePolicyFor(
          "other-project",
          43,
          "acme/other-project",
        ),
      }),
    },
    `${BASE_SECRETS},V3_SEAL_KEY,CLOUD_KEK_CURRENT`,
  );
  expect(run.output).not.toContain("Refused");
  expect(run.status).toBe(0);
}, 30_000);

test("preflight refuses malformed or unadmitted merge policies locally", () => {
  const ci = mergePolicyFor("ci-project", 42, "acme/ci-project");
  const other = mergePolicyFor("other-project", 43, "acme/other-project");
  for (const [label, vars] of [
    ["invalid json", { FORGE_MERGE_POLICIES: "{invalid" }],
    [
      "unadmitted key",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          gamma: mergePolicyFor("gamma", 44, "acme/gamma"),
        }),
      },
    ],
    [
      "project mismatch",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": mergePolicyFor("other-project", 42, "acme/ci-project"),
          "other-project": other,
        }),
      },
    ],
    [
      "repositoryId mismatch",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": mergePolicyFor("ci-project", 43, "acme/ci-project"),
          "other-project": other,
        }),
      },
    ],
    [
      "omits admitted project",
      { FORGE_MERGE_POLICIES: policiesVar({ "ci-project": ci }) },
    ],
    [
      "non-bootstrap missing slug",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "other-project": mergePolicyFor("other-project", 43),
        }),
      },
    ],
    [
      "non-bootstrap traversal slug",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "other-project": mergePolicyFor("other-project", 43, "../x"),
        }),
      },
    ],
    [
      "bootstrap slug mismatch",
      {
        GITHUB_REPOSITORY: "acme/wrong",
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "other-project": other,
        }),
      },
    ],
    [
      "bootstrap placeholder slug",
      {
        GITHUB_REPOSITORY: "<owner>/<repo>",
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "other-project": other,
        }),
      },
    ],
    [
      "case-colliding key",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "Ci-project": mergePolicyFor("Ci-project", 42, "acme/ci-project"),
          "other-project": other,
        }),
      },
    ],
    [
      "duplicate key",
      {
        FORGE_MERGE_POLICIES: escapeVar(
          `{"ci-project":${JSON.stringify(ci)},"ci-project":${JSON.stringify(ci)},"other-project":${JSON.stringify(other)}}`,
        ),
      },
    ],
    [
      "escaped duplicate key",
      {
        FORGE_MERGE_POLICIES: escapeVar(
          `{"\\u0063i-project":${JSON.stringify(ci)},"ci-project":${JSON.stringify(ci)},"other-project":${JSON.stringify(other)}}`,
        ),
      },
    ],
    [
      "traversal key",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "other-project": other,
          "../x": other,
        }),
      },
    ],
    [
      "malformed key with space",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "other-project": other,
          "a b": other,
        }),
      },
    ],
  ] as const) {
    const run = runPreflight(
      {
        FORGE_V3_PROJECTS: "ci-project,other-project",
        ...vars,
      },
      BASE_SECRETS,
    );
    expect(run.status, label).not.toBe(0);
    expect(run.output, label).toContain("var FORGE_MERGE_POLICIES is invalid");
    expect(run.calls, label).toBe("");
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

test("preflight refuses a missing data key secret and passes when it is present", () => {
  const vars = { FORGE_V3_PROJECTS: "ci-project" };
  const missing = runPreflight(vars, `${BASE_SECRETS},V3_SEAL_KEY`);
  expect(missing.status).not.toBe(0);
  expect(missing.output).toContain(
    "secret CLOUD_KEK_CURRENT is not set on the Worker",
  );
  expect(missing.output).not.toContain("secret V3_SEAL_KEY is not set");
  const present = runPreflight(
    vars,
    `${BASE_SECRETS},V3_SEAL_KEY,CLOUD_KEK_CURRENT`,
  );
  expect(present.output).not.toContain("Refused");
  expect(present.status).toBe(0);
}, 30_000);

test("preflight adds no data key requirement without a v3 selector", () => {
  const run = runPreflight({}, BASE_SECRETS);
  expect(run.output).not.toContain("Refused");
  expect(run.status).toBe(0);
}, 30_000);
