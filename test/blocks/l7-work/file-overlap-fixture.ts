import { expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { laneBin, laneCli } from "./lane-repository-fixture.ts";

export const brief = ".worktrees/briefs/overlap.md";
export const sharedFile = "src/ui/ask.rs";
export const advisoryGit = (args: readonly string[]) =>
  args[0] === "--no-replace-objects" || args[0] === "ls-remote";
export const mapWarnings = (reply: object) =>
  (reply as Pick<ResultEnvelope, "warnings">).warnings.filter(({ code }) =>
    code.startsWith("WORK_FILE"),
  );
export const expectUnprovedGit = (reply: object) =>
  expect(mapWarnings(reply)).toEqual([
    {
      code: "WORK_FILE_MAP_INCOMPLETE",
      message:
        "File overlap map incomplete (advisory Git process cost unavailable). Some overlap may be missing.",
    },
  ]);
export const planned = { title: "Shared file", expectedFiles: [sharedFile] };
export const laneInput = (id: string) => ({ id, brief, branch: `feat/${id}` });
export const hasIncompleteMap = (reply: object) =>
  mapWarnings(reply).some(({ code }) => code === "WORK_FILE_MAP_INCOMPLETE");

export function observedCli(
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
