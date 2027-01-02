import { afterAll, expect, spyOn, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { projectFolders } from "../../support/project-temp.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssembly } from "../../../src/assembly/index.ts";
import * as providers from "../../../src/assembly/providers.ts";
import { blockCapture } from "../../../src/assembly/capture.ts";
import { firstPartyBlocks } from "../../../src/assembly/first-party.ts";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { inlineWorkPrimitives } from "../../../tools/bundle-work-primitives.ts";
import type { CloneLaneState } from "../../../src/adapters/fs/clone-files.ts";

const namespace = "forge/work",
  head = "a".repeat(40),
  moved = "c".repeat(40);
const actor = { kind: "agent" as const, id: "worker" };
const session = { id: "release", device: "fixture" };

const workSource = fileURLToPath(firstPartyBlocks["forge/work"]!);
let stagedWorkDir: string | undefined;
let stagedWork: Promise<string> | undefined;
function prepareWorkBlock(): Promise<string> {
  return (stagedWork ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-release-rec-work-"));
    stagedWorkDir = dir;
    try {
      const target = join(dir, "work");
      cpSync(workSource, target, {
        recursive: true,
        filter: (path) => !path.endsWith(".cts"),
      });
      writeFileSync(
        join(target, "entry.cjs"),
        await inlineWorkPrimitives(
          new Bun.Transpiler({ loader: "ts" }).transformSync(
            readFileSync(join(workSource, "entry.cts"), "utf8"),
          ),
          join(workSource, "record-primitives.ts"),
        ),
      );
      return target;
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      stagedWorkDir = undefined;
      stagedWork = undefined;
      throw error;
    }
  })());
}
afterAll(() => {
  if (stagedWorkDir) rmSync(stagedWorkDir, { recursive: true, force: true });
});

async function fixture(
  options: {
    cwd?: string | ((laneWorktree: string) => string);
    projectRoot?: (root: string, laneWorktree: string) => string;
    platform?: NodeJS.Platform | undefined;
    registered?: boolean;
    prunableBranch?: string;
    laneState?: CloneLaneState;
    laterLaneState?: CloneLaneState;
    movedFolder?: string;
    callerTimesOut?: boolean;
    laneError?: Error;
    branchHead?: string;
    base?: string;
    truncateTree?: boolean;
    probeExitCode?: number;
    probeStdout?: string;
    callerRevParse?:
      ((callerCwd: string, laneWorktree: string) => string) | undefined;
  } = {},
) {
  const {
    work: folder,
    deviceRoot,
    cleanup,
  } = projectFolders("forge-release-rec-");
  const root = join(folder, "project");
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        work: {
          source: { builtin: "forge/work" },
          config: { idPrefix: "sample", lanes: { base: "main" } },
        },
      },
    }),
  );
  const source = workSource,
    target = await prepareWorkBlock();
  const lane = {
    issue: "work-1",
    branch: "feature",
    worktree: join(root, ".worktrees", "feature"),
    brief: "",
    base: options.base ?? head,
  };
  const files = new Map([["forge-lanes.json", JSON.stringify([lane])]]);
  const calls: string[][] = [];
  const mutations: string[] = [];
  let laneReads = 0;
  const registered = options.registered ?? true;
  const branchHead = options.branchHead ?? head;
  const laneState = options.laneState ?? "missing";
  const callerCwd =
    typeof options.cwd === "function"
      ? options.cwd(lane.worktree)
      : (options.cwd ?? root);
  const projectRoot = options.projectRoot
    ? options.projectRoot(root, lane.worktree)
    : root;
  const processService: providers.ProcessService = {
    cwd: callerCwd,
    capability: "forge.process/v1",
    cleanupBudgetMs: providers.processCleanupBudgetMs(),
    resolve: (path) => ({ kind: "resolved", path }),
    run(_executable, args, runOptions) {
      calls.push([...args]);
      let stdout = "",
        exitCode = 0,
        timedOut = false,
        truncated = false;
      if (
        ["fetch", "update-ref", "merge", "reset"].includes(args[0]!) ||
        (args[0] === "branch" && args.some((arg) => /^-[dD]$/.test(arg))) ||
        (args[0] === "worktree" && args[1] === "remove")
      )
        mutations.push(args.join(" "));
      if (args[0] === "worktree" && args[1] === "list") {
        stdout = registered
          ? `worktree ${root}\0branch refs/heads/main\0\0worktree ${lane.worktree}\0branch refs/heads/${lane.branch}\0\0`
          : `worktree ${root}\0branch refs/heads/main\0\0`;
        if (options.prunableBranch)
          stdout += `worktree ${lane.worktree}\0branch refs/heads/${options.prunableBranch}\0prunable gitdir file points to non-existent location\0\0`;
        if (options.movedFolder)
          stdout += `worktree ${join(root, ".worktrees", options.movedFolder)}\0branch refs/heads/${lane.branch}\0\0`;
        if (options.truncateTree) truncated = true;
      } else if (args[0] === "worktree" && args[1] === "remove") {
        stdout = "";
      } else if (args.includes("--is-inside-work-tree")) {
        stdout = "true";
        exitCode = registered ? 0 : 1;
      } else if (args[0] === "-C" && args.includes("--show-toplevel")) {
        if (options.probeExitCode !== undefined) {
          exitCode = options.probeExitCode;
          stdout = options.probeStdout ?? "";
        } else if (!registered) {
          exitCode = laneState === "missing" ? 128 : 0;
          stdout =
            laneState === "missing" ? "" : `${root}\n.worktrees/feature/\n`;
        } else {
          stdout = lane.worktree;
        }
      } else if (args.includes("--show-toplevel")) {
        if (
          runOptions.cwd === callerCwd &&
          callerCwd !== root &&
          args.includes("--show-prefix")
        ) {
          timedOut = options.callerTimesOut ?? false;
          stdout = options.callerRevParse
            ? options.callerRevParse(callerCwd, lane.worktree)
            : `${lane.worktree}\n${callerCwd.slice(lane.worktree.length).replace(/^[\\/]+/, "")}`;
        } else {
          stdout = root;
        }
      } else if (args[0] === "rev-parse" && args[1] === "--verify") {
        stdout = branchHead;
        exitCode = branchHead ? 0 : 1;
      } else if (args[0] === "ls-files") {
        stdout = "H visible.txt\0";
      }
      const stream = () => ({
        head: "",
        tail: "",
        encoding: "base64" as const,
        totalBytes: Buffer.byteLength(stdout),
        digest: "sha256:fixture",
        complete: true,
      });
      return Promise.resolve({
        stdout,
        stderr: "",
        exitCode,
        signal: null,
        timedOut,
        truncated,
        durationMs: 0,
        supervision: {
          mode: "supervised",
          backend: "process-group",
          supervisorPid: 1,
          stoppedPids: [],
          confirmed: true,
          supervisorResidentBytes: 0,
        },
        outputEvidence: { stdout: stream(), stderr: stream() },
      });
    },
  };
  const cloneFiles: providers.FilesService = {
    canonicalDirectory: (path) => path,
    root,
    roots: { project: projectRoot, git: root, common: root },
    read: (path) => files.get(path),
    write: (path, text) => {
      mutations.push(`write ${path}`);
      files.set(path, text);
    },
    remove: (path) => {
      mutations.push(`remove ${path}`);
      files.delete(path);
    },
    inspect: () => undefined,
    lane: () => {
      if (options.laneError) throw options.laneError;
      laneReads += 1;
      return laneReads > 1 ? (options.laterLaneState ?? laneState) : laneState;
    },
    laneDiscard: () => undefined,
    laneSweep: () => Promise.resolve(undefined),
    list: () => [],
    lock: () => ({ release: () => {} }),
    snapshot: () => Promise.resolve({ head, filesDigest: head }),
  };
  const open = blockCapture.open.bind(blockCapture),
    factory = providers.createAssemblyProviders;
  const mocks = [
    spyOn(blockCapture, "open").mockImplementation((path) =>
      open(path === source ? target : path),
    ),
    spyOn(providers, "projectStateRoot").mockResolvedValue(root),
    spyOn(providers, "checkoutScopeRoot").mockResolvedValue(root),
    spyOn(providers, "idPrefixObservation").mockResolvedValue([]),
    spyOn(providers, "createAssemblyProviders").mockImplementation(
      (...args) => {
        const base = factory(...args);
        return {
          ...base,
          process: () => processService,
          environment: (scope) => {
            const env = base.environment(scope);
            if (!options.platform) return env;
            return {
              ...env,
              get platform() {
                return options.platform!;
              },
            };
          },
          openFiles: () =>
            Promise.resolve({
              ownership: "owned" as const,
              value: cloneFiles,
              close: () => Promise.resolve(),
            }),
        };
      },
    ),
  ];
  const assembly = await createAssembly({
    root,
    deviceRoot,
    providers: { env: {} },
  });
  let request = 0;
  const invoke = (op: string, input: object) =>
    assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: `release-rec-${++request}`,
      op,
      input,
      caller: "agent",
      context: { actor, session, project: { id: root, root } },
    });
  const created = await invoke("issue.create", { title: "Release recovery" });
  expect(created.ok, JSON.stringify(created)).toBe(true);
  const opened = await createSqliteStore(folder).open({
    path: join(root, ".forge", "state.sqlite"),
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const owner = new StateOwner(opened.handle.value, { now: () => Date.now() });
  const row = owner.get(namespace, "issue:work-1")!;
  owner.put(
    namespace,
    row.key,
    {
      ...(row.value as object),
      status: "closed",
      withoutReceipt: "closed by hand",
    },
    actor,
    { expectRevision: row.revision },
  );
  return {
    root,
    lane,
    calls,
    mutations,
    files,
    invoke,
    async close() {
      await opened.handle.close();
      await assembly.close();
      for (const mock of mocks) mock.mockRestore();
      cleanup();
    },
  };
}

test("lane release refuses when the caller folder cannot be seen", async () => {
  const f = await fixture({ cwd: "" });
  try {
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
    if (!result.ok) expect(result.error.message).toMatch(/caller/i);
    expect(f.calls).toEqual([]);
    expect(f.mutations).toEqual([]);
    expect(JSON.parse(f.files.get("forge-lanes.json")!)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30_000);

for (const mode of [
  "target",
  "nested",
  "windows-case",
  "short-name",
] as const) {
  test(`lane release refuses from inside ${mode} with no removal attempted`, async () => {
    const f = await fixture({
      cwd: (laneWorktree) =>
        mode === "target"
          ? laneWorktree
          : mode === "nested"
            ? join(laneWorktree, "src", "sub")
            : mode === "windows-case"
              ? laneWorktree.toUpperCase()
              : join(tmpdir(), "SHORT~1", "sub"),
      platform: mode === "windows-case" ? "win32" : undefined,
      callerRevParse:
        mode === "short-name"
          ? (_cwd, laneWorktree) => `${laneWorktree}\nsub/\n`
          : undefined,
    });
    try {
      const result = await f.invoke("lane.release", { id: "sample-1" });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT" },
      });
      if (!result.ok) {
        expect(result.error.message).toContain("run it from the main checkout");
        expect(result.error.repair).toBe(
          "Run forge lane release sample-1 from the main checkout",
        );
        expect(JSON.stringify(result)).not.toContain(
          JSON.stringify(f.root).slice(1, -1),
        );
      }
      expect(
        f.calls.some((args) => args[0] === "worktree" && args[1] === "remove"),
      ).toBe(false);
      expect(f.mutations).toEqual([]);
      expect(JSON.parse(f.files.get("forge-lanes.json")!)).toHaveLength(1);
    } finally {
      await f.close();
    }
  }, 30_000);
}

test("lane release refuses when lost registration has a dirty leftover", async () => {
  const f = await fixture({
    registered: false,
    laneState: "leftover",
    branchHead: head,
  });
  try {
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
    if (!result.ok) {
      expect(result.error.message).toContain(".worktrees/feature");
      expect(result.error.message).toContain("not proven empty");
    }
    expect(f.mutations).toEqual([]);
    expect(JSON.parse(f.files.get("forge-lanes.json")!)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30_000);

test("lane release refuses when lost registration still looks like a worktree root", async () => {
  const f = await fixture({
    registered: false,
    laneState: "worktree",
    branchHead: head,
  });
  try {
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
    if (!result.ok) {
      expect(result.error.message).toContain(".worktrees/feature");
    }
    expect(f.mutations).toEqual([]);
    expect(JSON.parse(f.files.get("forge-lanes.json")!)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30_000);

test("lane release finishes on lost registration with a missing folder and keeps a branch that has commits beyond its base", async () => {
  const f = await fixture({
    registered: false,
    laneState: "missing",
    branchHead: moved,
  });
  try {
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result).toMatchObject({
      ok: true,
      result: { issue: "sample-1", removed: true, keptBranch: "feature" },
    });
    expect(
      f.calls.some((args) => args[0] === "worktree" && args[1] === "remove"),
    ).toBe(false);
    expect(JSON.parse(f.files.get("forge-lanes.json")!)).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("lane release finishes on lost registration with a clean empty leftover", async () => {
  const f = await fixture({
    registered: false,
    laneState: "empty",
    branchHead: head,
  });
  try {
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result).toMatchObject({
      ok: true,
      result: { issue: "sample-1", removed: true, keptBranch: "feature" },
    });
    expect(
      f.calls.some((args) => args[0] === "worktree" && args[1] === "remove"),
    ).toBe(false);
    expect(JSON.parse(f.files.get("forge-lanes.json")!)).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("lane release clears a registration Git kept for a deleted folder before dropping the lane", async () => {
  const f = await fixture({ registered: false, prunableBranch: "feature" });
  try {
    expect(await f.invoke("lane.release", { id: "sample-1" })).toMatchObject({
      ok: true,
      result: { issue: "sample-1", removed: true, keptBranch: "feature" },
    });
    expect(f.mutations[0]).toBe(`worktree remove ${f.lane.worktree}`);
    expect(JSON.parse(f.files.get("forge-lanes.json")!)).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

for (const [name, options, message] of [
  [
    "an empty folder is left",
    { prunableBranch: "feature", laneState: "empty" },
    "delete that empty folder",
  ],
  ["it is on another branch", { prunableBranch: "other" }, "on another branch"],
] as const)
  test(`lane release keeps the lane when Git still lists it and ${name}`, async () => {
    const f = await fixture({ registered: false, ...options });
    try {
      const result = await f.invoke("lane.release", { id: "sample-1" });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT" },
      });
      if (!result.ok) {
        expect(result.error.message).toContain(message);
        expect(result.error.message).not.toContain(f.root);
      }
      expect(f.mutations).toEqual([]);
      expect(JSON.parse(f.files.get("forge-lanes.json")!)).toHaveLength(1);
    } finally {
      await f.close();
    }
  }, 30_000);

for (const [name, options, message] of [
  [
    "a file appears in the lane folder during the checks",
    { laneState: "empty", laterLaneState: "leftover" },
    "changed during the release",
  ],
  [
    "the lane's worktree was moved to another folder",
    { movedFolder: "renamed" },
    "checked out in another folder",
  ],
  [
    "Git cannot say which folder the caller is in",
    { cwd: join(tmpdir(), "alias"), callerTimesOut: true },
    "run it from the main checkout",
  ],
] as const)
  test(`lane release keeps the lane when ${name}`, async () => {
    const f = await fixture({ registered: false, ...options });
    try {
      const result = await f.invoke("lane.release", { id: "sample-1" });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT" },
      });
      if (!result.ok) {
        expect(result.error.message).toContain(message);
        expect(result.error.message).not.toContain(f.root);
      }
      expect(f.mutations).toEqual([]);
      expect(JSON.parse(f.files.get("forge-lanes.json")!)).toHaveLength(1);
    } finally {
      await f.close();
    }
  }, 30_000);

test("lane release refuses on lost registration when the branch no longer exists", async () => {
  const f = await fixture({
    registered: false,
    laneState: "empty",
    branchHead: "",
  });
  try {
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
    if (!result.ok) {
      expect(result.error.message).toContain(
        "Lane branch feature was not found",
      );
    }
    expect(f.mutations).toEqual([]);
    expect(JSON.parse(f.files.get("forge-lanes.json")!)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30_000);

test("lane release reports git output over the cap as over the output limit, not a timeout", async () => {
  const f = await fixture({ truncateTree: true });
  try {
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
    if (!result.ok) {
      expect(result.error.message).toMatch(/output limit/i);
      expect(result.error.message).not.toMatch(/timed out/i);
    }
    expect(f.mutations).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);
