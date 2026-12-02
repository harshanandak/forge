import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ProcessPort } from "../../../src/ports/process.ts";
import { record } from "../../../src/surface/dispatch.ts";
import type { SurfaceResponse } from "../../../src/surface/result.ts";
import { gitResolutionFixture } from "../../fixtures/git-resolution.ts";
import { latest, savedReport, setLevel } from "./debug-fixtures.ts";
import { reportFixture } from "./fixtures.ts";
import { fingerprint, ok, summary } from "./probes.ts";

setDefaultTimeout(30_000);

const privateMessage = "FixturePrivateFailureMessage";
const externalPath = "/tmp/FixturePrivateExternalFrame";
const checkedPr = "314159";
const runtimeFile = resolve(
  import.meta.dirname,
  "../../../dist/src/core/runtime/index.js",
);
const reportArgs = ["report", "create", summary];
const check = {
  check: { source: { builtin: "forge/check" }, config: { commands: {} } },
};

function failingProcess(
  f: ReturnType<typeof reportFixture>,
  git: ReturnType<typeof gitResolutionFixture>,
  error: unknown,
) {
  let resolutions = 0;
  const gitDir = join(f.root, ".git");
  mkdirSync(gitDir);
  const processPort: ProcessPort = {
    capability: "forge.process/v1",
    resolve(name, env) {
      if (name === "gh") {
        resolutions++;
        throw error;
      }
      return git.resolve(name, env);
    },
    run(_exe, args) {
      expect(args).toEqual([
        "-C",
        f.root,
        "rev-parse",
        "--path-format=absolute",
        "--absolute-git-dir",
        "--git-common-dir",
      ]);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: `${gitDir}\n${gitDir}\n`,
        stderr: "",
        timedOut: false,
        truncated: false,
        durationMs: 0,
      });
    },
  };
  const env = { HOME: f.home, USERPROFILE: f.home, ...git.env };
  return { opts: { processPort, env }, resolutions: () => resolutions };
}

function knownStack() {
  const error = Object.assign(new Error(privateMessage), {
    code: "FIXTURE_FAILURE",
  });
  error.stack = [
    `Error: ${privateMessage}`,
    `    at ProjectCredential (${externalPath}:11:12)`,
    ...Array.from(
      { length: 21 },
      (_, index) => `    at Runtime.invoke (${runtimeFile}:${index + 1}:7)`,
    ),
  ].join("\n");
  return error;
}

test("R5 preserves the CLI failure and persists only bounded first-party observations", async () => {
  using f = reportFixture();
  using git = gitResolutionFixture();
  f.configure(check);
  const { opts, resolutions } = failingProcess(f, git, knownStack());
  const args = ["pr", "state", checkedPr];
  let original: SurfaceResponse | undefined;
  await f.withAssembly(async ({ cli }) => {
    const result = await cli(args);
    expect(result.exitCode).toBe(1);
    expect(result.envelope).toMatchObject({
      ok: false,
      op: "pr.state",
      status: "FAIL",
      error: {
        code: "BLOCK_EXECUTION_FAILED",
        message: "block execution failed",
        retry: "reconcile_first",
        observed: { cause: { name: "Error", code: "FIXTURE_FAILURE" } },
      },
      warnings: [],
    });
    expect(resolutions()).toBe(1);
    original = result;
    expect((await savedReport(f)).rows).toEqual([]);
    await setLevel(cli, "debug");
    const before = await savedReport(f);
    for (let index = 0; index < 50; index++) {
      expect(ok((await cli(["check", "list"])).envelope).commands).toEqual(
        expect.any(Array),
      );
    }
    expect(await savedReport(f)).toEqual(before);
    expect(existsSync(join(f.root, ".forge/state.sqlite"))).toBe(false);
    const failed = await cli(args);
    expect(failed).toEqual(original);
    expect(resolutions()).toBe(2);
    expect((await savedReport(f)).row).toBeUndefined();
  }, opts);

  await f.withAssembly(async ({ cli }) => {
    expect(ok((await cli(reportArgs)).envelope).fingerprint).toBe(fingerprint);
  });
  const saved = await savedReport(f);
  const bundle = record(latest(saved)?.value);
  expect(
    bundle?.stack,
    "R5 persisted failure observation includes first-party frames",
  ).toEqual({
    op: "pr.state",
    frames: Array.from({ length: 20 }, (_, index) => ({
      module: "core/runtime/index.js",
      symbol: "Runtime.invoke",
      line: index + 1,
      column: 7,
    })),
  });
  expect(bundle?.omitted).toEqual({ stack: 1, recent: 1 });
  const recent = bundle?.recent as Record<string, unknown>[];
  expect(recent).toHaveLength(50);
  expect(
    recent
      .slice(0, -1)
      .every(({ op, status }) => op === "check.list" && status === "OK"),
  ).toBe(true);
  expect(recent.at(-1)).toMatchObject({
    op: "pr.state",
    status: "FAIL",
    code: "BLOCK_EXECUTION_FAILED",
  });
  for (const item of recent) {
    expect(Object.keys(item).sort()).toEqual([
      "at",
      "code",
      "durationMs",
      "op",
      "status",
    ]);
    expect(item.durationMs).toEqual(expect.any(Number));
    expect(
      Number.isFinite(item.durationMs) && Number(item.durationMs) >= 0,
    ).toBe(true);
  }
  expect(Buffer.byteLength(JSON.stringify(bundle?.stack))).toBeLessThanOrEqual(
    8 * 1024,
  );
  expect(Buffer.byteLength(JSON.stringify(recent))).toBeLessThanOrEqual(
    8 * 1024,
  );
  const evidence = JSON.stringify([original, saved]);
  for (const value of [
    privateMessage,
    externalPath,
    "ProjectCredential",
    runtimeFile,
    checkedPr,
  ])
    expect(evidence).not.toContain(value);
});

test("R5 an uninspectable error stack leaves the operation failure intact", async () => {
  using f = reportFixture();
  using git = gitResolutionFixture();
  f.configure(check);
  const error = Object.assign(new Error(privateMessage), {
    code: "FIXTURE_FAILURE",
  });
  Object.defineProperty(error, "stack", {
    get() {
      throw new Error("FixturePrivateInspectionFailure");
    },
  });
  const { opts, resolutions } = failingProcess(f, git, error);
  await f.withAssembly(async ({ cli }) => {
    await setLevel(cli, "debug");
    const result = await cli(["pr", "state", checkedPr]);
    expect(result.exitCode).toBe(1);
    expect(result.envelope).toMatchObject({
      ok: false,
      op: "pr.state",
      error: {
        code: "BLOCK_EXECUTION_FAILED",
        retry: "reconcile_first",
        observed: { cause: { code: "FIXTURE_FAILURE" } },
      },
    });
    expect(resolutions()).toBe(1);
    expect(ok((await cli(reportArgs)).envelope).count).toBe(1);
  }, opts);
  const saved = await savedReport(f);
  expect(
    latest(saved)?.value,
    "a failure without a usable stack still yields a debug bundle",
  ).toMatchObject({
    stack: "unavailable",
    recent: [expect.objectContaining({ op: "pr.state", status: "FAIL" })],
  });
  expect(JSON.stringify(saved)).not.toMatch(/FixturePrivate/);
});
