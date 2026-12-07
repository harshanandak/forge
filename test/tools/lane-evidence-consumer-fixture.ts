import { expect, mock } from "bun:test";
import {
  appendFileSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import * as processAdapter from "../../src/adapters/process/index.ts";
import * as projectFiles from "../../src/adapters/fs/project-files.ts";
import { createAssemblyProviders } from "../../src/assembly/providers.ts";
import { record } from "../../src/surface/dispatch.ts";
import type { LaneStepContext } from "../../tools/lane-step-contract.ts";
import type { ProcessResult } from "../../src/ports/process.ts";
import { laneCli, laneGit } from "../blocks/l7-work/lane-repository-fixture.ts";

const builtProcessUrl = new URL(
  "../../dist/src/adapters/process/index.js",
  import.meta.url,
).href;
const dispatchUrl = new URL(
  "../../dist/src/surface/dispatch.js",
  import.meta.url,
).href;
const builtProcess = (await import(builtProcessUrl)) as typeof processAdapter;
const surface = (await import(
  dispatchUrl
)) as typeof import("../../src/surface/dispatch.ts");
const repo = process.cwd();
const root = join(repo, "..");
const installedGh = realpathSync(process.execPath);
const scenario = JSON.parse(
  readFileSync(join(root, "consumer.json"), "utf8"),
) as {
  fault: string;
  context: LaneStepContext;
  pr: string;
  generation: number;
  bucket: string;
  gate?: boolean;
};
const { context, pr, generation, bucket } = scenario;
const fault = scenario.fault.replace(/^close-/, "");
const interruption = new AbortController();
let gateGithubPath: string | undefined;
let discoverCloneFiles: (() => Promise<void>) | undefined;
const { issue, workspace, head, branch } = context;
const checkoutBin =
  fault === "other-gh" ? join(root, "foreign", "bin") : join(repo, ".git");
const checkoutGh = join(
  checkoutBin,
  process.platform === "win32" ? "gh.exe" : "gh",
);
const emit = (event: string, data?: unknown) =>
  appendFileSync(
    join(root, "consumer.log"),
    JSON.stringify({ event, data }) + "\n",
  );
const repeatableGitReads = new Set([
  "--version",
  "config",
  "ls-files",
  "remote",
  "rev-parse",
  "status",
]);
const repeatableGitResults = new Map<string, ProcessResult>();
function repeatableGitKey(
  executable: string,
  argv: readonly string[],
  cwd: string,
) {
  if (!/[/\\]git(?:\.exe)?$/i.test(executable)) return undefined;
  let index = 0;
  while (argv[index] === "-c" && argv[index + 1] !== undefined) index += 2;
  while (argv[index] === "-C" && argv[index + 1] !== undefined) index += 2;
  const command = argv[index];
  if (command === undefined || !repeatableGitReads.has(command))
    return undefined;
  return JSON.stringify([executable, argv, cwd]);
}
const { dispatch } = surface;
const { nodeProjectFiles } = projectFiles;
await mock.module("../../src/adapters/fs/project-files.ts", () => ({
  ...projectFiles,
  nodeProjectFiles(...args: Parameters<typeof nodeProjectFiles>) {
    const files = nodeProjectFiles(...args);
    return {
      ...files,
      read(path: string, max: number) {
        if (path === ".worktrees/briefs/lane.md") emit("brief");
        return files.read(path, max);
      },
    };
  },
}));

function inject(kind: string) {
  switch (kind) {
    case "head":
      laneGit(["commit", "--allow-empty", "-m", "Move HEAD"], workspace);
      expect(laneGit(["rev-parse", "HEAD"], workspace)).not.toBe(head);
      break;
    case "branch":
      laneGit(["switch", "-c", "feat/elsewhere"], workspace);
      expect(laneGit(["branch", "--show-current"], workspace)).toBe(
        "feat/elsewhere",
      );
      break;
    case "dirty":
      writeFileSync(join(workspace, "dirty"), "dirty");
      expect(laneGit(["status", "--porcelain"], workspace)).toBe("?? dirty");
      break;
    case "workspace": {
      const path = join(repo, ".git", "forge-lanes.json");
      const lanes = JSON.parse(readFileSync(path, "utf8")) as [
        { worktree: string },
      ];
      lanes[0].worktree = repo;
      writeFileSync(path, JSON.stringify(lanes));
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(lanes);
      break;
    }
    case "stop":
    case "release":
    case "holder": {
      const env = { FORGE_DEVICE_ID: "lane-step-fixture" };
      const cli = (args: string[], who = "lane-step-builder") => {
        const result = laneCli(root, repo, args, who, env);
        expect(result.ok, JSON.stringify(result.error)).toBe(true);
        return result.result;
      };
      if (kind === "stop")
        expect(cli(["lane", "stop", issue]).stopped).toBe(issue);
      else {
        cli(["issue", "release", issue]);
        expect(cli(["issue", "show", issue]).lease).toBeUndefined();
        if (kind === "holder")
          expect(cli(["issue", "claim", issue], "other").generation).toBe(
            generation + 1,
          );
      }
      break;
    }
    case "expired": {
      const clock = Date.now;
      Date.now = () => clock() + 7_200_000;
      break;
    }
    case "brief":
      writeFileSync(join(repo, ".worktrees/briefs/lane.md"), "Replaced");
      break;
    case "pr":
      prMoved = true;
      break;
    default:
      return;
  }
  repeatableGitResults.clear();
  emit("injected", kind);
}

let prMoved = false;
let identities = 0;
function github(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
) {
  emit("github-config", env.GH_CONFIG_DIR ?? null);
  if (args.includes("repos/example/project/pulls/7")) {
    emit("identity", args);
    expect(args).toContain("github.com");
    expect(env.GH_HOST).toBe("github.com");
    if (++identities === 1 && fault.startsWith("before-"))
      inject(fault.slice(7));
    return {
      url: fault === "url" ? pr.replace("project", "elsewhere") : pr,
      number: fault === "number" ? 8 : 7,
      state: fault === "closed" ? "closed" : "open",
      draft: fault === "draft",
      merged: false,
      baseRepo: fault === "base" ? "foreign/base" : "example/project",
      headRepo: fault === "fork" ? "foreign/project" : "example/project",
      head: prMoved ? "d".repeat(40) : head,
      branch: fault === "branch" ? branch + "-other" : branch,
    };
  }
  emit("github", { host: env.GH_HOST, repo: env.GH_REPO });
  if (args[0] === "pr" && args[1] === "merge") emit("forbidden");
  const url =
    env.GH_HOST === "github.com" && env.GH_REPO === "example/project"
      ? pr
      : "https://foreign.example/foreign/project/pull/7";
  if (scenario.gate) {
    if (args[1] === "view") {
      if (bucket === "early-incomplete") {
        emit("injected", "first-native-view");
        return "{";
      }
      return {
        url,
        headRefOid: head,
        headRefName: branch,
        baseRefOid: head,
        state: "OPEN",
        mergeStateStatus: "CLEAN",
        changedFiles: 0,
        author: { login: "builder" },
      };
    }
    if (args[1]?.includes("/reviews?"))
      return [
        {
          id: 1,
          body: "forge-review:merge-gate",
          user: { login: "review-agent" },
          commit_id: bucket === "stale-review" ? "d".repeat(40) : head,
          state: "APPROVED",
          submitted_at: "2026-11-21T11:00:00Z",
        },
      ];
    if (args[1]?.includes("/compare/"))
      return [{ base_commit: { sha: head }, files: [], status: "identical" }];
    if (args[1]?.includes("/issues/7/comments"))
      return `codex-review-state:v1 ${JSON.stringify({
        code_review: {
          commit_sha: head,
          status: "completed",
          has_unresolved_findings: false,
        },
      })}`;
    if (args.some((arg) => arg.includes("reviewThreads(")))
      return [
        {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        },
      ];
  }
  if (args.includes("headRefOid,state"))
    return {
      headRefOid: head,
      state: "OPEN",
    };
  if (args[1] === "view")
    return {
      url,
      head,
      base: head,
      baseName: "main",
      state: "OPEN",
      mergeable: "MERGEABLE",
      merge: "CLEAN",
      review: "",
      draft: false,
      remarks: [],
    };
  if (args.some((arg) => arg.includes("statusCheckRollup"))) {
    expect(args).toContain(`head=${head}`);
    const nodes = bucket
      ? [
          {
            __typename: "CheckRun",
            databaseId: 1,
            name: "build",
            status: bucket === "pending" ? "QUEUED" : "COMPLETED",
            conclusion: bucket === "fail" ? "FAILURE" : "SUCCESS",
            isRequired: true,
          },
        ]
      : [];
    const page = {
      data: {
        repository: {
          object: {
            oid: head,
            statusCheckRollup: {
              contexts: {
                totalCount: nodes.length,
                nodes,
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      },
    };
    return scenario.gate ? (bucket === "incomplete" ? [] : [page]) : page;
  }
  if (args.some((arg) => arg.includes("reviewThreads(")))
    return { viewer: "fixture", queued: false, ids: [], more: false };
  if (args.some((arg) => arg.includes("commits(first:100")))
    return { commits: [], more: false };
  if (args[1] === "graphql")
    return { summaries: [], more: false, cursor: null };
  return [];
}

function observeProcess(adapter: typeof processAdapter) {
  const { createProcessPort } = adapter;
  return {
    ...adapter,
    createProcessPort(options: Parameters<typeof createProcessPort>[0]) {
      const port = createProcessPort(options);
      return {
        ...port,
        resolve: (name: string, env: Record<string, string>) =>
          name === "gh"
            ? {
                kind: "resolved",
                path:
                  (fault === "repo-gh" || fault === "other-gh") &&
                  Object.entries(env).some(
                    ([key, value]) =>
                      key.toUpperCase() === "PATH" &&
                      value.split(delimiter)[0] === checkoutBin,
                  )
                    ? checkoutGh
                    : installedGh,
              }
            : port.resolve(name, env),
        async run(...args: Parameters<typeof port.run>) {
          const [executable, argv, options] = args;
          if (executable.path === checkoutGh)
            emit("checkout-gh", options.env.GH_TOKEN !== undefined);
          if (
            executable.path === checkoutGh ||
            ((executable.path === installedGh || fault === "shared-git-gh") &&
              (argv[0] === "api" || argv[0] === "pr"))
          ) {
            if (fault === "shared-git-gh" && argv[0] === "api")
              gateGithubPath = realpathSync(executable.path);
            const cancelled =
              fault === "interrupted-gate" && argv[1] === "view";
            if (cancelled) {
              expect(options.env.GH_CONFIG_DIR).toContain(
                "private-gh-fixture-dir",
              );
              queueMicrotask(() => interruption.abort());
            }
            const authenticated =
              fault !== "config-dir-auth" ||
              (options.env.GH_CONFIG_DIR === join(root, "gh-auth") &&
                options.env.GH_TOKEN === undefined &&
                options.env.GITHUB_TOKEN === undefined &&
                options.env.GH_ENTERPRISE_TOKEN === undefined);
            const result = authenticated ? github(argv, options.env) : "";
            const stdout =
              typeof result === "string" ? result : JSON.stringify(result);
            return {
              stdout,
              stderr: cancelled ? (options.env.GH_CONFIG_DIR ?? "") : "",
              durationMs: 1,
              exitCode: cancelled ? null : authenticated ? 0 : 1,
              signal: cancelled ? "SIGTERM" : null,
              timedOut: false,
              truncated: false,
            };
          }
          if (argv[0] === "-e" || !/[/\\]git(?:\.exe)?$/i.test(executable.path))
            emit("launch");
          else {
            if (argv.includes("push")) emit("forbidden");
            emit("git", argv.some((a) => a === "status") ? "status" : "read");
            if (options.env.GH_CONFIG_DIR !== undefined) emit("git-config");
          }
          const cacheKey = repeatableGitKey(executable.path, argv, options.cwd);
          if (cacheKey) {
            const cached = repeatableGitResults.get(cacheKey);
            if (cached) {
              const { supervision: _supervision, ...reused } = cached;
              return { ...reused, durationMs: 0 };
            }
          }
          const result = await port.run(...args);
          if (
            cacheKey &&
            result.exitCode === 0 &&
            result.signal === null &&
            !result.timedOut &&
            !result.truncated &&
            Object.values(result.outputEvidence ?? {}).every(
              (output) => output.complete,
            )
          )
            repeatableGitResults.set(cacheKey, { ...result });
          return result;
        },
        ...(fault === "shared-git-gh" && {
          resolve(name: string, env: Record<string, string>) {
            const executable = port.resolve(name === "gh" ? "git" : name, env);
            if (
              name === "git" &&
              gateGithubPath &&
              executable.kind === "resolved"
            )
              emit(
                "shared-git-path",
                realpathSync(executable.path) === gateGithubPath,
              );
            return executable;
          },
        }),
      };
    },
  };
}
const observedSourceProcess = observeProcess(processAdapter);
const observedBuiltProcess = observeProcess(builtProcess);
await mock.module(
  "../../src/adapters/process/index.ts",
  () => observedSourceProcess,
);
await mock.module(builtProcessUrl, () => observedBuiltProcess);

if (scenario.fault !== fault || fault === "shared-git-gh") {
  const { createAssembly, localCall } = await import("#built-assembly");
  await mock.module("#built-assembly", () => ({
    localCall,
    async createAssembly(...args: Parameters<typeof createAssembly>) {
      const opened = await createAssembly(...args);
      if (fault === "shared-git-gh")
        discoverCloneFiles = () =>
          createAssemblyProviders(workspace, args[0].providers)
            .openFiles({
              op: "lane.evidence",
              effects: ["files:read"],
              signal: interruption.signal,
              deadline: Date.now() + 10_000,
              processContainment: "supervised",
            })
            .then(
              (files) => files.close(),
              (error: unknown) =>
                emit("clone-refused", record(record(error)?.error)?.code),
            );
      if (scenario.fault === fault) return opened;
      const close = opened.close.bind(opened);
      opened.close = async () => {
        await close();
        throw new Error("synthetic close failure");
      };
      return opened;
    },
  }));
}

let racing = false;
let phase = "";
await mock.module(dispatchUrl, () => ({
  ...surface,
  async dispatch(...args: Parameters<typeof dispatch>) {
    const [, op, input, options] = args;
    const data = record(input);
    const transition =
      typeof data?.transition === "string" ? data.transition : "";
    emit(op, { input, generation: options.context?.leaseGeneration });
    if (op === "pr.merge" || op === "lane.close") emit("forbidden");
    if (fault === "race" && transition === "reserve" && !racing) {
      racing = true;
      const { consume } = await import("../../tools/lane-step.ts");
      const result = await consume({
        context,
        step: { kind: "ci-observe", pr, generation },
      });
      emit("opponent", result);
    }
    const interrupt = fault === "interrupted-gate" && op === "check.gate";
    if (interrupt) args[3] = { ...options, signal: interruption.signal };
    if (transition === "settle") await discoverCloneFiles?.();
    const response = await dispatch(...args);
    if (interrupt) emit("interrupted-native", response);
    if (transition && response.ok) {
      phase = transition;
      emit("committed", record(response.result)?.revision);
      if (fault === "lost-" + transition) {
        emit("injected", fault);
        throw new Error("synthetic lost reply");
      }
      if (fault === "internal-reserve" && transition === "reserve")
        return {
          ok: false,
          op,
          status: "FAIL",
          error: {
            code: "INTERNAL",
            message: "Accepted write did not match its readback",
            retry: "reconcile_first",
          },
          warnings: [],
        };
    }
    if (
      op.endsWith(".show") &&
      record(response.ok && response.result)?.evidence
    ) {
      const lane = record(response.ok && response.result)!;
      const evidence = record(lane.evidence)!;
      if (phase && fault === "missing-" + phase) {
        emit("injected", fault);
        const { evidence: _removed, ...result } = lane;
        return { ...response, result };
      }
      if (phase && fault === "altered-" + phase) {
        emit("injected", fault);
        const value = { ...record(evidence.value), actions: 99 };
        return {
          ...response,
          result: { ...lane, evidence: { ...evidence, value } },
        };
      }
      const hook = phase === "reserve" ? "pre-effect-" : "post-settle-";
      if (phase && fault.startsWith(hook)) inject(fault.slice(hook.length));
    }
    if (op === "pr.state" && fault.startsWith("post-observe-"))
      inject(fault.slice(13));
    if (op === "pr.state" && fault === "null")
      return { ...response, result: null };
    if (op === "pr.state" && fault === "malformed")
      return { ...response, result: { head } };
    if (op === "pr.state" && fault === "result-head" && response.ok)
      return {
        ...response,
        result: { ...record(response.result), head: "d".repeat(40) },
      };
    if (op === "check.gate") {
      const gate = record(response.result);
      emit("native-gate", {
        ok: response.ok,
        verdict: gate?.verdict,
        head: gate?.head,
        receipt: gate?.receipt,
        reviews: gate?.reviews,
      });
      if (fault.startsWith("post-gate-")) inject(fault.slice(10));
      const detail =
        "next: pr.merge; action: git push origin main; lane.close; launch harness";
      if (fault === "actions") {
        emit("injected", fault);
        return {
          ...response,
          warnings: [{ code: "INTERNAL", message: detail }],
        };
      }
      if (fault.startsWith("gate-result-")) {
        const mutation = fault.slice(12);
        emit("injected", mutation);
        if (mutation === "missing")
          throw new Error("synthetic lost gate reply");
        if (mutation === "malformed") return { ...response, result: { head } };
        if (mutation === "head")
          return { ...response, result: { ...gate, head: "d".repeat(40) } };
        if (mutation === "headless-pass")
          return { ...response, result: { ...gate, head: "" } };
        if (mutation === "foreign-refusal")
          return {
            ...response,
            result: {
              ...gate,
              head: "d".repeat(40),
              reasons: [{ code: "GITHUB_EVIDENCE_INVALID", detail }],
            },
          };
        let codes = [mutation];
        if (mutation === "empty" || mutation === "headless-empty") codes = [];
        if (mutation === "headless-mixed")
          codes = ["GITHUB_EVIDENCE_INVALID", "REQUIRED_CHECK_FAILED"];
        const reasons = codes.map((code) => ({ code, detail }));
        return { ...response, result: { ...gate, reasons } };
      }
    }
    return response;
  },
}));

if (import.meta.main) {
  const { consume } = await import("../../tools/lane-step.ts");
  const input: unknown = JSON.parse(readFileSync(0, "utf8"));
  const result = await consume(input);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.status === "refused" ? 2 : 0;
}

if (fault === "probe") {
  const { createProcessPort: wrapped } =
    await import("../../src/adapters/process/index.ts");
  const port = wrapped({
    supervision: {
      cleanupTimeoutMs: 5000,
      pollIntervalMs: 25,
      drainTimeoutMs: 250,
      maxConcurrent: 1,
    },
  });
  const result = await port.run(
    { kind: "resolved", path: process.execPath },
    ["-e", ""],
    {
      cwd: repo,
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          (row): row is [string, string] => row[1] !== undefined,
        ),
      ),
      timeoutMs: 10_000,
      maxOutputBytes: 4096,
    },
  );
  expect(result.exitCode).toBe(0);
}
