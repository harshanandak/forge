import { expect, test } from "bun:test";
import { composeGithub } from "../../cloud/src/github-compose.ts";
import {
  readMergePolicy,
  readMergePolicyEntry,
  readMergePolicyPreimage,
  validateMergePolicies,
} from "../../cloud/src/merge-policy.ts";

function policyFor(project: string, repositoryId = 42, repository?: string) {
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
function mappedEnv(
  policies: Record<string, unknown> = {
    alpha: policyFor("alpha", 42, "acme/alpha"),
  },
) {
  return {
    FORGE_CLOUD_PROJECT: "alpha",
    FORGE_V3_PROJECTS: "alpha,beta",
    GITHUB_REPOSITORY: "acme/alpha",
    GITHUB_REPOSITORY_ID: "42",
    FORGE_MERGE_POLICIES: JSON.stringify(policies),
  };
}
const unavailable = { ok: false, code: "UNAVAILABLE" } as const;

test("bootstrap policy is unchanged when FORGE_MERGE_POLICIES is unset", async () => {
  const env = {
    FORGE_CLOUD_PROJECT: "alpha",
    GITHUB_REPOSITORY_ID: "42",
    GITHUB_MERGE_POLICY: JSON.stringify(policyFor("alpha")),
  };
  expect(readMergePolicyPreimage(env).ok).toBe(true);
  expect(readMergePolicyPreimage(env, "alpha").ok).toBe(true);
  expect(readMergePolicyPreimage(env, "beta")).toMatchObject(unavailable);
  const read = await readMergePolicy(env, "alpha");
  expect(read.ok).toBe(true);
  if (read.ok) expect(read.policy.digest).toMatch(/^[a-f0-9]{64}$/);
}, 15_000);

test("the mapped policy for a project does not serve another project", async () => {
  const env = mappedEnv();
  expect(readMergePolicyPreimage(env, "alpha").ok).toBe(true);
  expect(readMergePolicyPreimage(env, "beta")).toMatchObject(unavailable);
  const read = await readMergePolicy(env, "alpha");
  expect(read.ok).toBe(true);
  if (read.ok) expect(read.policy.project).toBe("alpha");
  const borrowed = mappedEnv({
    alpha: policyFor("alpha", 42, "acme/alpha"),
    beta: policyFor("alpha", 42, "acme/alpha"),
  });
  expect(readMergePolicyPreimage(borrowed, "beta")).toMatchObject(unavailable);
  expect(validateMergePolicies(borrowed)).toBe(false);
}, 15_000);

test("an admitted project without a policy entry is unavailable and rejected by validateMergePolicies", () => {
  const missingBeta = mappedEnv();
  expect(readMergePolicyPreimage(missingBeta, "beta")).toMatchObject(
    unavailable,
  );
  expect(validateMergePolicies(missingBeta)).toBe(false);
  const emptied = { ...missingBeta, FORGE_MERGE_POLICIES: "{}" };
  expect(readMergePolicyPreimage(emptied, "alpha")).toMatchObject(unavailable);
  expect(validateMergePolicies(emptied)).toBe(false);
}, 15_000);

test("project B gets B's repository slug and fails closed without one", async () => {
  const both = mappedEnv({
    alpha: policyFor("alpha", 42, "acme/alpha"),
    beta: policyFor("beta", 43, "acme/beta"),
  });
  expect(validateMergePolicies(both)).toBe(true);
  const entry = readMergePolicyEntry(both, "beta");
  expect(entry).toMatchObject({
    ok: true,
    repository: { host: "github.com", owner: "acme", repo: "beta" },
    policy: { project: "beta", repositoryId: 43 },
  });
  const ports = {
    fetch: () => Promise.reject(new Error("no network")),
    now: () => 1_000,
    deadline: () => () => {},
  };
  const composedB = composeGithub(both, ports, "beta");
  expect(composedB.repository).toEqual({
    host: "github.com",
    owner: "acme",
    repo: "beta",
  });
  expect(
    await composedB.credential(42, new AbortController().signal),
  ).toBeNull();
  const betaMissingSlug = mappedEnv({
    alpha: policyFor("alpha", 42, "acme/alpha"),
    beta: policyFor("beta", 43),
  });
  expect(readMergePolicyPreimage(betaMissingSlug, "beta")).toMatchObject(
    unavailable,
  );
  expect(validateMergePolicies(betaMissingSlug)).toBe(false);
  const failedB = composeGithub(betaMissingSlug, ports, "beta");
  expect(failedB.repository).toEqual({
    host: "github.com",
    owner: "",
    repo: "",
  });
  expect(await failedB.mergePolicy()).toMatchObject(unavailable);
  expect(await failedB.credential(42, new AbortController().signal)).toBeNull();
  for (const badSlug of [
    "../x",
    "acme/..",
    "acme/.",
    "acme/foo/bar",
    "bad",
    "<owner>/<repo>",
    "",
  ]) {
    const badEnv = mappedEnv({
      alpha: policyFor("alpha", 42, "acme/alpha"),
      beta: policyFor("beta", 43, badSlug),
    });
    expect(readMergePolicyPreimage(badEnv, "beta")).toMatchObject(unavailable);
    expect(validateMergePolicies(badEnv)).toBe(false);
  }
}, 15_000);

test("bootstrap keeps global GITHUB_REPOSITORY fallback and checks entry slug mismatch", () => {
  const fallback = mappedEnv({
    alpha: policyFor("alpha", 42),
    beta: policyFor("beta", 43, "acme/beta"),
  });
  expect(validateMergePolicies(fallback)).toBe(true);
  expect(readMergePolicyEntry(fallback, "alpha")).toMatchObject({
    ok: true,
    repository: { host: "github.com", owner: "acme", repo: "alpha" },
  });
  const mismatched = mappedEnv({
    alpha: policyFor("alpha", 42, "acme/other"),
    beta: policyFor("beta", 43, "acme/beta"),
  });
  expect(readMergePolicyPreimage(mismatched, "alpha")).toMatchObject(
    unavailable,
  );
  expect(validateMergePolicies(mismatched)).toBe(false);
  const noGlobalOrEntry = {
    ...mappedEnv({
      alpha: policyFor("alpha", 42),
      beta: policyFor("beta", 43, "acme/beta"),
    }),
    GITHUB_REPOSITORY: undefined,
  };
  expect(readMergePolicyPreimage(noGlobalOrEntry, "alpha")).toMatchObject(
    unavailable,
  );
  expect(validateMergePolicies(noGlobalOrEntry)).toBe(false);
}, 15_000);

test("mapped policies validate keys, case collisions, duplicates, traversal names, and repository", () => {
  const full = mappedEnv({
    alpha: policyFor("alpha", 42, "acme/alpha"),
    beta: policyFor("beta", 43, "acme/beta"),
  });
  expect(validateMergePolicies(full)).toBe(true);
  expect(
    validateMergePolicies({ ...full, FORGE_MERGE_POLICIES: "{invalid" }),
  ).toBe(false);
  expect(
    validateMergePolicies(
      mappedEnv({ gamma: policyFor("gamma", 44, "acme/gamma") }),
    ),
  ).toBe(false);
  for (const [label, raw] of [
    [
      "case-collision alone",
      JSON.stringify({ Alpha: policyFor("Alpha", 42, "acme/alpha") }),
    ],
    [
      "case-collision alongside admitted",
      JSON.stringify({
        alpha: policyFor("alpha", 42, "acme/alpha"),
        Alpha: policyFor("Alpha", 42, "acme/alpha"),
        beta: policyFor("beta", 43, "acme/beta"),
      }),
    ],
    [
      "duplicate key",
      `{"alpha":${JSON.stringify(policyFor("alpha", 42, "acme/alpha"))},"alpha":${JSON.stringify(policyFor("alpha", 42, "acme/alpha"))},"beta":${JSON.stringify(policyFor("beta", 43, "acme/beta"))}}`,
    ],
    [
      "escaped duplicate key",
      `{"\\u0061lpha":${JSON.stringify(policyFor("alpha", 42, "acme/alpha"))},"alpha":${JSON.stringify(policyFor("alpha", 42, "acme/alpha"))},"beta":${JSON.stringify(policyFor("beta", 43, "acme/beta"))}}`,
    ],
    [
      "traversal key",
      JSON.stringify({
        alpha: policyFor("alpha", 42, "acme/alpha"),
        beta: policyFor("beta", 43, "acme/beta"),
        "../x": policyFor("beta", 43, "acme/beta"),
      }),
    ],
    [
      "space in key",
      JSON.stringify({
        alpha: policyFor("alpha", 42, "acme/alpha"),
        beta: policyFor("beta", 43, "acme/beta"),
        "a b": policyFor("beta", 43, "acme/beta"),
      }),
    ],
  ] as const) {
    const badEnv = { ...full, FORGE_MERGE_POLICIES: raw };
    expect(validateMergePolicies(badEnv), label).toBe(false);
    expect(readMergePolicyPreimage(badEnv, "alpha"), label).toMatchObject(
      unavailable,
    );
    expect(readMergePolicyPreimage(badEnv, "beta"), label).toMatchObject(
      unavailable,
    );
  }
  expect(
    readMergePolicyPreimage(
      mappedEnv({ alpha: policyFor("alpha", 43, "acme/alpha") }),
      "alpha",
    ),
  ).toMatchObject(unavailable);
}, 15_000);
