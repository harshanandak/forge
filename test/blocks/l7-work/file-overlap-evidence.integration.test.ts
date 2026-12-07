import { expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { resolveFileOverlap } from "../../../src/blocks/work/file-overlap.ts";
import schema from "../../../src/blocks/work/schemas/config.json" with { type: "json" };
import { validateWithSchema } from "../../../src/contract/schema.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import {
  advisoryProject,
  advisoryGitAvailable,
  laneBin,
  laneCli,
  laneCommands,
  laneGit,
  laneRepository,
} from "./lane-repository-fixture.ts";

const brief = ".worktrees/briefs/overlap.md";
const sharedFile = "src/ui/ask.rs";
const launch = (await import(
  new URL("../../../dist/src/adapters/process/run.js", import.meta.url).href
)) as typeof import("../../../src/adapters/process/run.ts");
const runProcess = launch.runProcess;
const advisoryGit = (args: readonly string[]) =>
  args[0] === "--no-replace-objects" || args[0] === "ls-remote";
const mapWarnings = (reply: object) =>
  (reply as Pick<ResultEnvelope, "warnings">).warnings.filter(({ code }) =>
    code.startsWith("WORK_FILE"),
  );
const expectUnprovedGit = (reply: object) =>
  expect(mapWarnings(reply)).toEqual([
    {
      code: "WORK_FILE_MAP_INCOMPLETE",
      message:
        "File overlap map incomplete (advisory Git process cost unavailable). Some overlap may be missing.",
    },
  ]);

const project = advisoryProject.bind(undefined, brief);
const planned = { title: "Shared file", expectedFiles: [sharedFile] };
const laneInput = (id: string) => ({ id, brief, branch: `feat/${id}` });
const hasIncompleteMap = (reply: object) =>
  mapWarnings(reply).some(({ code }) => code === "WORK_FILE_MAP_INCOMPLETE");

function observedCli(
  root: string,
  repo: string,
  args: string[],
  {
    failList = false,
    snapshot,
    now,
    grantChange,
  }: {
    failList?: boolean;
    snapshot?: { sha: string; config: string; ref?: string };
    now?: number;
    grantChange?: { id: string; regrant: boolean };
  } = {},
) {
  const capture = join(root, "processes.log");
  writeFileSync(capture, "");
  const moduleUrl = (source: string) =>
    `data:text/javascript,${encodeURIComponent(source)}`;
  const built = (module: string) =>
    new URL(`../../../dist/src/${module}.js`, import.meta.url).href;
  const run = built("adapters/process/run");
  const wrappedRun = moduleUrl(`
    export * from ${JSON.stringify(run)};
    import { runProcess as run } from ${JSON.stringify(run)};
    import { appendFileSync } from "node:fs";
    import { spawnSync } from "node:child_process";
    export async function runProcess(executable, args, ...tail) {
      appendFileSync(${JSON.stringify(capture)}, JSON.stringify(args) + "\\n");
      const snapshot = ${JSON.stringify(snapshot)};
      if (snapshot && args[0] === "--no-replace-objects") {
        const op = args[2];
        const stdout = op === "rev-parse" && args.at(-1) === (snapshot.ref ?? snapshot.sha) + "^{commit}"
          ? snapshot.sha + "\\n"
          : op === "ls-tree" && args.at(-1) === snapshot.sha
            ? "tracked\\0"
            : op === "cat-file" && args.at(-1) === snapshot.sha + ":.forge/config.yaml"
              ? snapshot.config : undefined;
        return { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? "",
          stderr: "", signal: null, timedOut: false, truncated: false, durationMs: 0 };
      }
      const result = await run(executable, args, ...tail);
      const grantChange = ${JSON.stringify(grantChange)};
      if (grantChange && args[0] === "fetch" && result.exitCode === 0) {
        const invoke = (command, input) => {
          const child = spawnSync(process.execPath, [
            ${JSON.stringify(laneBin)}, "issue", command, "--input", JSON.stringify(input),
          ], { encoding: "utf8", windowsHide: true, timeout: 10000 });
          if (child.status !== 0 || !JSON.parse(child.stdout).ok)
            throw new Error("Fixture grant change failed: " + child.stdout + child.stderr);
        };
        invoke("release", { id: grantChange.id });
        if (grantChange.regrant) invoke("claim", { id: grantChange.id, ttlSeconds: 9 });
      }
      return result;
    }
  `);
  const resolver = built("adapters/process/resolve");
  const proof = moduleUrl(`
    export * from ${JSON.stringify(resolver)};
    export async function proveAdvisoryGit(executable) {
      return { executable, unchanged: () => true };
    }
  `);
  const hooks = moduleUrl(`
    import { registerHooks } from "node:module";
    if (${now !== undefined}) Date.now = () => ${now};
    if (${snapshot !== undefined})
      Object.defineProperty(performance, "now", { value: () => 0 });
    if (${failList}) {
      const { Runtime } = await import(${JSON.stringify(built("core/runtime/index"))});
      const invoke = Runtime.prototype.invoke;
      Runtime.prototype.invoke = function(request, ...rest) {
        if (request.op === "issue.list") throw new Error("Fixture issue store read failed");
        return invoke.call(this, request, ...rest);
      };
    }
    registerHooks({ resolve(specifier, context, next) {
      const found = next(specifier, context);
      const wrapped = ${JSON.stringify(wrappedRun)};
      const proof = ${JSON.stringify(proof)};
      if (${snapshot !== undefined} && found.url === ${JSON.stringify(resolver)} && context.parentURL !== proof)
        return { ...found, url: proof };
      return found.url === ${JSON.stringify(run)} && context.parentURL !== wrapped
        ? { ...found, url: wrapped } : found;
    } });
  `);
  const reply = laneCli(
    root,
    repo,
    args,
    "coordinator",
    { FORGE_DEVICE_ID: "lane-fixture" },
    ["--import", hooks],
  );
  const calls = readFileSync(capture, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
  return { reply, calls };
}

test("a short grant skips the advisory process", async () => {
  await project(async ({ good }, repo, root) => {
    const id = String((await good("issue.create", planned)).id);
    const { reply, calls } = observedCli(root, repo, [
      "issue",
      "claim",
      "--input",
      JSON.stringify({ id, ttlSeconds: 1 }),
    ]);
    expect(reply.ok).toBe(true);
    expect(calls.filter(advisoryGit)).toEqual([]);
    expect(mapWarnings(reply)[0]?.message ?? "").toContain(
      "claim lease is too short",
    );
  });
}, 30_000);

test("a branch collision refuses before any advisory reads", async () => {
  await project(async ({ good }, repo, root) => {
    const id = String((await good("issue.create", planned)).id);
    laneGit(["branch", `feat/${id}`], repo);
    const { reply, calls } = observedCli(root, repo, [
      "lane",
      "start",
      "--input",
      JSON.stringify(laneInput(id)),
    ]);
    expect(reply.error?.code).toBe("INPUT_CONFLICT");
    expect(calls.filter(advisoryGit)).toEqual([]);
  });
}, 30_000);

test("lane starts never launch an advisory-owned remote helper", async () => {
  await project(async ({ good }, repo, root) => {
    const first = String((await good("issue.create", planned)).id);
    const second = String(
      (
        await good("issue.create", {
          ...planned,
          expectedFiles: ["elsewhere.rs"],
        })
      ).id,
    );
    const remote = laneGit(["remote", "get-url", "origin"], repo);
    laneGit(["remote", "set-url", "origin", pathToFileURL(remote).href], repo);
    for (const id of [first, second]) {
      const { reply, calls } = observedCli(root, repo, [
        "lane",
        "start",
        "--input",
        JSON.stringify(laneInput(id)),
      ]);
      expect(reply.ok, JSON.stringify(reply)).toBe(true);
      expect(existsSync(join(String(reply.result.worktree), ".git"))).toBe(
        true,
      );
      expect(calls.filter(advisoryGit)).toEqual([]);
      expect(mapWarnings(reply)[0]?.message ?? "").toContain(
        "trusted default policy unavailable",
      );
    }
  });
}, 30_000);

for (const mode of [
  "adoption",
  "configured base",
  "short grant",
  "disjoint",
  "release",
  "short re-grant",
] as const)
  test(`a lane start reports the available overlap evidence for ${mode}`, async () => {
    await project(async ({ good }, repo, root) => {
      const id = String((await good("issue.create", planned)).id);
      const cli = (args: string[]) =>
        laneCli(root, repo, args, "coordinator", {
          FORGE_DEVICE_ID: "lane-fixture",
        });
      const claim = cli(["issue", "claim", id]);
      expect(claim.ok).toBe(true);
      const sha = laneGit(["rev-parse", "HEAD"], repo);
      let base = sha;
      const grantChanged = mode === "release" || mode === "short re-grant";
      const configPath = join(repo, ".forge/config.yaml");
      const config = readFileSync(configPath, "utf8");
      if (mode === "adoption")
        laneGit(
          [
            "worktree",
            "add",
            "-b",
            laneInput(id).branch,
            join(repo, ".worktrees", id),
            sha,
          ],
          repo,
        );
      if (mode === "configured base") {
        laneGit(["switch", "-c", "alternate"], repo);
        laneGit(["commit", "--allow-empty", "-m", "alternate tip"], repo);
        base = laneGit(["rev-parse", "HEAD"], repo);
        laneGit(["push", "origin", "alternate"], repo);
        laneGit(["switch", "main"], repo);
        expect(base).not.toBe(sha);
        writeFileSync(
          configPath,
          config.replace('"max":3', '"max":3,"base":"alternate"'),
        );
      }
      const { reply, calls } = observedCli(
        root,
        repo,
        ["lane", "start", "--input", JSON.stringify(laneInput(id))],
        {
          snapshot: { sha: base, config },
          ...(grantChanged
            ? { grantChange: { id, regrant: mode === "short re-grant" } }
            : {}),
          ...(mode === "short grant"
            ? { now: Date.parse(String(claim.result.expiresAt)) - 1000 }
            : {}),
        },
      );
      expect(reply.ok, JSON.stringify(reply)).toBe(true);
      expect(reply.result).toMatchObject({
        issue: id,
        base,
        lease: {
          expiresAt: claim.result.expiresAt,
          generation: claim.result.generation,
        },
      });
      const shown = cli(["lane", "show", id]);
      expect(shown.ok).toBe(true);
      if (grantChanged) {
        const { lease: _prior, ...lane } = reply.result;
        const { lease: current, ...saved } = shown.result;
        expect(saved).toEqual(lane);
        if (mode === "release") expect(current).toBeUndefined();
        else
          expect(current).toMatchObject({
            generation: Number(claim.result.generation) + 1,
          });
        expect(hasIncompleteMap(reply)).toBe(true);
        expect(calls.filter(advisoryGit)).toEqual([]);
        return;
      }
      expect(reply.result).toEqual(shown.result);
      expect(calls.flat()).not.toContain("ls-remote");
      if (mode === "disjoint") {
        expect(mapWarnings(reply)).toEqual([]);
        expect(calls.filter(advisoryGit).length).toBeGreaterThan(0);
        return;
      }
      const reason =
        mode === "short grant"
          ? "claim lease is too short"
          : "trusted default policy unavailable";
      expect(mapWarnings(reply)).toEqual([
        {
          code: "WORK_FILE_MAP_INCOMPLETE",
          message: `File overlap map incomplete (${reason}). Some overlap may be missing.`,
        },
      ]);
      expect(calls.filter(advisoryGit)).toEqual([]);
    });
  }, 30_000);
