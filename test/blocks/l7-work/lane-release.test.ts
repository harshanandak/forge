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
import { InvocationServices } from "../../../src/core/runtime/services.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { inlineWorkPrimitives } from "../../../tools/bundle-work-primitives.ts";

const namespace = "forge/work",
  head = "a".repeat(40),
  merge = "b".repeat(40);
const actor = { kind: "agent" as const, id: "worker" };
const session = { id: "release", device: "fixture" };

/** Real assembly, schemas and state authority; only clone files and external commands are fake. */
const source = fileURLToPath(firstPartyBlocks["forge/work"]!);
let cachedWork: { root: string; target: string } | undefined;
async function workBlock() {
  if (cachedWork) return cachedWork.target;
  const root = mkdtempSync(join(tmpdir(), "forge-release-block-"));
  const target = join(root, "work");
  cpSync(source, target, {
    recursive: true,
    filter: (path) => !path.endsWith(".cts"),
  });
  writeFileSync(
    join(target, "entry.cjs"),
    await inlineWorkPrimitives(
      new Bun.Transpiler({ loader: "ts" }).transformSync(
        readFileSync(join(source, "entry.cts"), "utf8"),
      ),
      join(source, "record-primitives.ts"),
    ),
  );
  cachedWork = { root, target };
  return target;
}
afterAll(() => {
  if (cachedWork) {
    rmSync(cachedWork.root, { recursive: true, force: true });
    cachedWork = undefined;
  }
});

async function fixture() {
  const {
    work: folder,
    deviceRoot,
    cleanup,
  } = projectFolders("forge-release-");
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
  const target = await workBlock();
  const lane = {
    issue: "work-1",
    branch: "feature",
    worktree: join(root, ".worktrees", "feature"),
    brief: "",
    base: head,
  };
  const files = new Map([["forge-lanes.json", JSON.stringify([lane])]]);
  const flags = {
    present: true,
    branch: true,
    locked: false,
    merged: false,
    dropped: false,
    localHead: head,
    registeredWorktree: lane.worktree,
    registeredBranch: lane.branch,
    canonicalWorktree: lane.worktree,
    indexEntries: "H visible.txt\0",
    truncateIndex: false,
    timeoutIndex: false,
    evidence: undefined as
      { command: string; mode: "incomplete" | "missing" } | undefined,
    afterRead: undefined as (() => void) | undefined,
    duringRemove: undefined as (() => Promise<void>) | undefined,
    afterCleanCheck: undefined as (() => Promise<void>) | undefined,
    duringRegistry: undefined as (() => void) | undefined,
    failRemove: false,
    releaseDeadline: 0,
    removeConfirmed: true,
    removeError: undefined as string | undefined,
    cancelRelease: () => {},
  };
  const calls: string[][] = [];
  const limits: { args: string[]; maxOutputBytes: number }[] = [];
  const mutations: string[] = [];
  const process: providers.ProcessService = {
    cwd: root,
    capability: "forge.process/v1",
    cleanupBudgetMs: providers.processCleanupBudgetMs(),
    resolve: (path) => ({ kind: "resolved", path }),
    async run(_executable, args, options) {
      calls.push([...args]);
      limits.push({ args: [...args], maxOutputBytes: options.maxOutputBytes });
      let stdout = "",
        exitCode = 0;
      if (
        ["fetch", "update-ref", "merge", "reset"].includes(args[0]!) ||
        (args[0] === "branch" && args.some((arg) => /^-[dD]$/.test(arg))) ||
        (args[0] === "worktree" && args[1] === "remove")
      )
        mutations.push(args.join(" "));
      if (args[0] === "pr")
        stdout = JSON.stringify({
          state: flags.dropped ? "CLOSED" : "MERGED",
          headRefName: lane.branch,
          baseRefName: "main",
          headRefOid: head,
          mergeCommit: flags.dropped ? null : { oid: merge },
          url: "https://github.com/example/repo/pull/1",
        });
      else if (args[0] === "worktree" && args[1] === "list")
        stdout = `worktree ${root}\0branch refs/heads/main\0\0worktree ${flags.registeredWorktree}\0branch refs/heads/${flags.registeredBranch}\0\0`;
      else if (args[0] === "worktree" && args[1] === "remove") {
        await flags.duringRemove?.();
        if (flags.removeError)
          throw Object.assign(
            new Error("Removal termination was not confirmed"),
            {
              code: flags.removeError,
            },
          );
        if (flags.failRemove) exitCode = 1;
        else flags.present = false;
      } else if (args[0] === "update-ref" && args[2] === "refs/heads/feature")
        flags.branch = false;
      else if (args[0] === "branch" && args.some((arg) => /^-[dD]$/.test(arg)))
        flags.branch = false;
      else if (args.includes("--is-inside-work-tree")) {
        stdout = "true";
        exitCode = flags.present ? 0 : 1;
      } else if (args.includes("symbolic-ref"))
        stdout = args.includes("refs/remotes/origin/HEAD")
          ? "refs/remotes/origin/main"
          : lane.branch;
      else if (args[0] === "for-each-ref")
        stdout = args[2]?.startsWith("refs/forge/")
          ? ""
          : flags.branch
            ? "refs/heads/feature"
            : "";
      else if (args.includes("--show-toplevel"))
        stdout = args[0] === "-C" ? flags.canonicalWorktree : root;
      else if (args[0] === "rev-parse") stdout = flags.localHead;
      else if (args[0] === "ls-files") stdout = flags.indexEntries;
      else if (args[0] === "merge-base") {
        stdout = args[1] === "--is-ancestor" ? "" : args[1]!;
        exitCode = flags.merged ? 0 : 1;
      }
      if (args[0] === "status") await flags.afterCleanCheck?.();
      // Like the real runner, cut output at the caller's cap and report truncation.
      let truncated = flags.truncateIndex && args[0] === "ls-files";
      if (Buffer.byteLength(stdout) > options.maxOutputBytes) {
        truncated = true;
        stdout = stdout.slice(0, options.maxOutputBytes);
      }
      // The hook runs after the command yields, while the lane lock must still be held.
      await Promise.resolve();
      const hook = flags.afterRead;
      flags.afterRead = undefined;
      hook?.();
      const stream = (complete: boolean) => ({
        head: "",
        tail: "",
        encoding: "base64" as const,
        totalBytes: Buffer.byteLength(stdout),
        digest: "sha256:fixture",
        complete,
      });
      const mark = flags.evidence;
      const evidence = mark && mark.command === args[0] ? mark.mode : undefined;
      return {
        stdout,
        stderr: "",
        exitCode,
        signal: null,
        timedOut: flags.timeoutIndex && args[0] === "ls-files",
        truncated,
        durationMs: 0,
        supervision: {
          mode: "supervised",
          backend: "process-group",
          supervisorPid: 1,
          stoppedPids: [],
          confirmed: args[1] === "remove" ? flags.removeConfirmed : true,
          supervisorResidentBytes: 0,
        },
        ...(evidence === "missing"
          ? {}
          : {
              outputEvidence: {
                stdout: stream(evidence !== "incomplete"),
                stderr: stream(true),
              },
            }),
      };
    },
  };
  const cloneFiles: providers.FilesService = {
    canonicalDirectory: (path) => path,
    root,
    roots: { project: root, git: root, common: root },
    read: (path) => files.get(path),
    write: (path, text) => {
      if (path === "forge-lanes.json") flags.duringRegistry?.();
      mutations.push(`write ${path}`);
      files.set(path, text);
    },
    remove: (path) => {
      mutations.push(`remove ${path}`);
      files.delete(path);
    },
    inspect: () => undefined,
    lane: () => "missing" as const,
    laneDiscard: () => undefined,
    laneSweep: () => Promise.resolve(undefined),
    list: () => [],
    lock: () => {
      flags.locked = true;
      return {
        release: () => {
          flags.locked = false;
        },
      };
    },
    snapshot: () => Promise.resolve({ head, filesDigest: head }),
  };
  const clock = { now: Date.now() };
  const starts = spyOn(InvocationServices.prototype, "startHandler");
  const authorizations = spyOn(
    InvocationServices.prototype,
    "authorizeFinalizer",
  );
  flags.cancelRelease = () => {
    const scope = starts.mock.contexts.at(-1) as InvocationServices;
    scope.controller.abort(
      new ForgeFailure({
        code: "INVOCATION_CANCELLED",
        message: "Injected cancellation",
        retry: "reconcile_first",
      }),
    );
  };
  const open = blockCapture.open.bind(blockCapture),
    factory = providers.createAssemblyProviders;
  const mocks = [
    starts,
    authorizations,
    spyOn(Date, "now").mockImplementation(() => clock.now),
    spyOn(blockCapture, "open").mockImplementation((path) =>
      open(path === source ? target : path),
    ),
    spyOn(providers, "projectStateRoot").mockResolvedValue(root),
    spyOn(providers, "checkoutScopeRoot").mockResolvedValue(root),
    spyOn(providers, "idPrefixObservation").mockResolvedValue([]),
    spyOn(providers, "createAssemblyProviders").mockImplementation(
      (...args) => ({
        ...factory(...args),
        process: (scope) => ({
          ...process,
          run: (executable, args, options) => {
            if (scope.op === "lane.release")
              flags.releaseDeadline = scope.deadline;
            return process.run(executable, args, options);
          },
        }),
        openFiles: () =>
          Promise.resolve({
            ownership: "owned" as const,
            value: cloneFiles,
            close: () => Promise.resolve(),
          }),
      }),
    ),
  ];
  const assembly = await createAssembly({
    root,
    deviceRoot,
    providers: { env: {} },
  });
  let request = 0;
  const invoke = (
    op: string,
    input: object,
    leased = false,
    sessionId = session.id,
  ) =>
    assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: `release-${++request}`,
      op,
      input,
      caller: "agent",
      context: {
        actor,
        session: { ...session, id: sessionId },
        project: { id: root, root },
        ...(leased ? { leaseGeneration: 1 } : {}),
      },
    });
  const created = await invoke("issue.create", { title: "Release" });
  expect(created.ok, JSON.stringify(created)).toBe(true);
  const opened = await createSqliteStore(folder).open({
    path: join(root, ".forge", "state.sqlite"),
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const owner = new StateOwner(opened.handle.value, { now: () => Date.now() });
  const change = (extra: object) => {
    const row = owner.get(namespace, "issue:work-1")!;
    owner.put(
      namespace,
      row.key,
      { ...(row.value as object), ...extra },
      actor,
      { expectRevision: row.revision },
    );
  };
  change({ status: "closed", withoutReceipt: "closed by hand" });
  const snapshot = () =>
    JSON.stringify({
      files: [...files],
      present: flags.present,
      branch: flags.branch,
    });
  return {
    root,
    clock,
    lane,
    flags,
    calls,
    limits,
    mutations,
    files,
    owner,
    authorizations,
    change,
    invoke,
    snapshot,
    claim: () =>
      owner.acquire(
        namespace,
        "issue:work-1",
        { actor, session },
        60_000,
        `claim-${++request}`,
      ),
    async close() {
      await opened.handle.close();
      await assembly.close();
      for (const mock of mocks.reverse()) mock.mockRestore();
      cleanup();
    },
  };
}

test("release through the assembly needs no lease, removes the lane and preserves its unmerged branch", async () => {
  const f = await fixture();
  try {
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(f.flags.present).toBe(false);
    expect(f.flags.branch).toBe(true);
    expect(JSON.parse(f.files.get("forge-lanes.json")!)).toEqual([]);
    expect(JSON.stringify(result.result)).toMatch(/feature/);
    expect(JSON.stringify(result.result)).toMatch(/kept|retain/i);
    expect(f.owner.get(namespace, "issue:work-1")!.value).toMatchObject({
      status: "closed",
    });
  } finally {
    await f.close();
  }
}, 30_000);

for (const reason of ["open", "live lease", "receipt"] as const) {
  test(`assembly release refuses ${reason} without git or file mutations`, async () => {
    const f = await fixture();
    try {
      if (reason === "open") f.change({ status: "open" });
      if (reason === "live lease") f.claim();
      if (reason === "receipt") f.change({ receipt: "proof" });
      const before = f.snapshot();
      const result = await f.invoke("lane.release", { id: "sample-1" });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT" },
      });
      expect(f.snapshot()).toBe(before);
      expect(f.mutations).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30_000);
}

for (const [flag, tag] of [
  ["assume-unchanged", "h"],
  ["skip-worktree", "S"],
] as const) {
  test(`assembly release refuses ${flag} before status or cleanup`, async () => {
    const f = await fixture();
    try {
      f.flags.indexEntries = `H visible.txt\0${tag} hidden.txt\0`;
      const before = f.snapshot();
      const result = await f.invoke("lane.release", { id: "sample-1" });
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: "INPUT_CONFLICT",
          message:
            "Clear assume-unchanged or skip-worktree flags before releasing the lane",
        },
      });
      expect(f.calls).toContainEqual(["ls-files", "-v", "-z"]);
      expect(f.calls.some((args) => args[0] === "status")).toBe(false);
      expect(
        f.calls.some((args) => args[0] === "worktree" && args[1] === "remove"),
      ).toBe(false);
      expect(f.snapshot()).toBe(before);
      expect(f.mutations).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30_000);
}

for (const path of [
  "traversal",
  "outside",
  "another lane",
  "root folder",
  "symlink escape",
] as const) {
  test(`assembly release refuses ${path} without git mutation or registry write`, async () => {
    const f = await fixture();
    try {
      const target =
        path === "traversal"
          ? `${f.root}/.worktrees/../outside`
          : path === "outside"
            ? join(f.root, "outside")
            : path === "root folder"
              ? join(f.root, ".worktrees")
              : join(f.root, ".worktrees", "other");
      f.flags.canonicalWorktree =
        path === "symlink escape" || path === "traversal"
          ? join(f.root, "outside")
          : target;
      f.flags.registeredWorktree = f.flags.canonicalWorktree;
      f.flags.registeredBranch = path === "another lane" ? "other" : "feature";
      f.files.set(
        "forge-lanes.json",
        JSON.stringify([
          { ...f.lane, worktree: target },
          ...(path === "another lane"
            ? [
                {
                  ...f.lane,
                  issue: "work-2",
                  worktree: target,
                  branch: "other",
                },
              ]
            : []),
        ]),
      );
      const before = f.snapshot();
      const result = await f.invoke("lane.release", { id: "sample-1" });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT" },
      });
      expect(f.snapshot()).toBe(before);
      expect(f.mutations).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30_000);
}

for (const race of ["reopened", "claimed"] as const) {
  test(`assembly release refuses an issue ${race} after its first awaited git read`, async () => {
    const f = await fixture();
    try {
      let injected = false;
      f.flags.afterRead = () => {
        expect(f.flags.locked).toBe(true);
        injected = true;
        if (race === "reopened") f.change({ status: "open" });
        else f.claim();
      };
      const before = f.snapshot();
      const result = await f.invoke("lane.release", { id: "sample-1" });
      expect(injected).toBe(true);
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT" },
      });
      expect(f.snapshot()).toBe(before);
      expect(f.mutations).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30_000);
}

for (const mode of ["keep-open", "dropped"] as const) {
  test(`assembly refuses lane close with ${mode} before any mutating git call`, async () => {
    const f = await fixture();
    try {
      if (mode === "keep-open") f.claim();
      else {
        f.change({ status: "open" });
        f.owner.acquire(
          namespace,
          "issue:work-1",
          { actor, session: { ...session, id: "other" } },
          60_000,
          "foreign",
        );
        f.flags.localHead = "c".repeat(40);
      }
      f.flags.dropped = mode === "dropped";
      f.flags.merged = true;
      const before = f.snapshot();
      const result = await f.invoke(
        "lane.close",
        {
          id: "sample-1",
          pr: 1,
          ...(mode === "dropped"
            ? { dropped: "Superseded" }
            : {
                receipt: "proof",
                ...(mode === "keep-open" ? { keepOpen: true } : {}),
              }),
        },
        true,
      );
      expect(result.ok, JSON.stringify(result)).toBe(false);
      expect(f.calls.length).toBeGreaterThan(0);
      expect(f.snapshot()).toBe(before);
      expect(f.mutations).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30_000);
}

const cleanupKey = "cleanup:work-1";
function cleanupHeld(f: Awaited<ReturnType<typeof fixture>>) {
  const value = f.owner.get(namespace, cleanupKey)?.value as
    { expiresAt: string } | undefined;
  return !!value && Date.parse(value.expiresAt) > f.clock.now;
}

for (const phase of ["before removal", "confirmed removal"] as const) {
  test(`cancelled release clears its own reservation after ${phase}`, async () => {
    const f = await fixture();
    try {
      expect(f.authorizations).not.toHaveBeenCalled();
      let reserved = false;
      const cancel = () => {
        reserved = cleanupHeld(f);
        f.flags.cancelRelease();
        return Promise.resolve();
      };
      if (phase === "before removal") f.flags.afterCleanCheck = cancel;
      else f.flags.duringRemove = cancel;
      const released = await f.invoke("lane.release", { id: "sample-1" });
      expect(f.authorizations).toHaveBeenCalledTimes(1);
      expect(f.authorizations.mock.calls[0]?.[1]).toBe(cleanupKey);
      expect(reserved).toBe(true);
      expect(released).toMatchObject({
        ok: false,
        error: { code: "INVOCATION_CANCELLED" },
      });
      expect(f.flags.present).toBe(phase === "before removal");
      expect(f.owner.get(namespace, cleanupKey)).toBeUndefined();
      f.change({ status: "open" });
      const claimed = await f.invoke("issue.claim", { id: "sample-1" });
      expect(claimed.ok, JSON.stringify(claimed)).toBe(true);
    } finally {
      await f.close();
    }
  }, 30_000);
}

for (const outcome of ["unconfirmed result", "TREE_KILL_FAILED"] as const) {
  test(`cancelled release retains its reservation after ${outcome}`, async () => {
    const f = await fixture();
    try {
      f.flags.failRemove = true;
      f.flags.removeConfirmed = false;
      if (outcome === "TREE_KILL_FAILED") f.flags.removeError = outcome;
      f.flags.duringRemove = () => {
        expect(cleanupHeld(f)).toBe(true);
        f.flags.cancelRelease();
        return Promise.resolve();
      };
      expect((await f.invoke("lane.release", { id: "sample-1" })).ok).toBe(
        false,
      );
      expect(cleanupHeld(f)).toBe(true);
      expect(f.flags.present).toBe(true);
      f.change({ status: "open" });
      expect(await f.invoke("issue.claim", { id: "sample-1" })).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT" },
      });
      const { expiresAt } = f.owner.get(namespace, cleanupKey)!.value as {
        expiresAt: string;
      };
      f.clock.now = Date.parse(expiresAt) + 1;
      expect((await f.invoke("issue.claim", { id: "sample-1" })).ok).toBe(true);
    } finally {
      await f.close();
    }
  }, 30_000);
}

test("cancelled release never clears a replacement reservation", async () => {
  const f = await fixture();
  try {
    let revision = 0;
    f.flags.afterCleanCheck = () => {
      const previous = f.owner.get(namespace, cleanupKey)!;
      revision = f.owner.put(namespace, cleanupKey, previous.value, actor, {
        expectRevision: previous.revision,
      }).revision;
      expect(revision).toBeGreaterThan(previous.revision);
      f.flags.cancelRelease();
      return Promise.resolve();
    };
    expect((await f.invoke("lane.release", { id: "sample-1" })).ok).toBe(false);
    expect(f.owner.get(namespace, cleanupKey)?.revision).toBe(revision);
    expect(cleanupHeld(f)).toBe(true);
    expect(f.flags.present).toBe(true);
    f.change({ status: "open" });
    expect(await f.invoke("issue.claim", { id: "sample-1" })).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
  } finally {
    await f.close();
  }
}, 30_000);

for (const failRemove of [false, true]) {
  test(`state cleanup reservation fences claiming through removal ${failRemove ? "failure" : "success"}`, async () => {
    const f = await fixture();
    try {
      const attempts: Awaited<ReturnType<typeof f.invoke>>[] = [];
      let duringRemove = false;
      let duringRegistry = false;
      let closedAtRemove = false;
      let unclaimedAtRemove = false;
      f.flags.failRemove = failRemove;
      f.flags.duringRemove = async () => {
        duringRemove = cleanupHeld(f);
        attempts.push(
          await f.invoke(
            "issue.claim",
            { id: "sample-1" },
            false,
            "competitor",
          ),
          await f.invoke("issue.claim", { id: "sample-1" }),
        );
        closedAtRemove =
          (f.owner.get(namespace, "issue:work-1")!.value as { status: string })
            .status === "closed";
        const lease = f.owner.lease(namespace, "issue:work-1");
        unclaimedAtRemove =
          !lease ||
          !!lease.releasedAt ||
          Date.parse(lease.expiresAt) <= f.clock.now;
      };
      f.flags.duringRegistry = () => {
        duringRegistry = cleanupHeld(f);
      };
      const released = await f.invoke("lane.release", { id: "sample-1" });
      expect(attempts).toHaveLength(2);
      for (const attempt of attempts) {
        expect(attempt).toMatchObject({
          ok: false,
          error: { code: "INPUT_CONFLICT", retry: "reconcile_first" },
        });
        if (attempt.ok) throw new Error("Cleanup allowed an issue mutation");
        expect(attempt.error.message).toMatch(/cleanup/i);
      }
      expect(duringRemove).toBe(true);
      expect(closedAtRemove).toBe(true);
      expect(unclaimedAtRemove).toBe(true);
      expect(released.ok, JSON.stringify(released)).toBe(!failRemove);
      expect(duringRegistry).toBe(!failRemove);
      expect(f.flags.present).toBe(failRemove);
      expect(f.flags.branch).toBe(true);
      expect(JSON.parse(f.files.get("forge-lanes.json")!)).toHaveLength(
        failRemove ? 1 : 0,
      );
      expect(cleanupHeld(f)).toBe(false);
      f.change({ status: "open" });
      const claimed = await f.invoke("issue.claim", { id: "sample-1" });
      expect(claimed.ok, JSON.stringify(claimed)).toBe(true);
    } finally {
      await f.close();
    }
  }, 30_000);
}

test("an external state-store reopen before removal preserves the checkout and cleanup refuses claim", async () => {
  const f = await fixture();
  try {
    let claimed: Awaited<ReturnType<typeof f.invoke>> | undefined;
    let reserved = false;
    f.flags.afterCleanCheck = async () => {
      reserved = cleanupHeld(f);
      f.change({ status: "open" });
      claimed = await f.invoke("issue.claim", { id: "sample-1" });
    };
    const before = f.snapshot();
    const released = await f.invoke("lane.release", { id: "sample-1" });
    expect(reserved).toBe(true);
    expect(claimed).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT", retry: "reconcile_first" },
    });
    if (!claimed || claimed.ok)
      throw new Error("Claim succeeded during cleanup");
    expect(claimed.error.message).toMatch(/cleanup/i);
    expect(released).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
    expect(f.snapshot()).toBe(before);
    expect(f.mutations).toEqual([]);
    expect(f.owner.lease(namespace, "issue:work-1")).toBeUndefined();
    expect(cleanupHeld(f)).toBe(false);
  } finally {
    await f.close();
  }
}, 30_000);

test("cleanup fences claim past the invocation deadline while removal is pending", async () => {
  const f = await fixture();
  try {
    const attempts: Awaited<ReturnType<typeof f.invoke>>[] = [];
    let expiresAt = "";
    f.flags.failRemove = true;
    f.flags.duringRemove = async () => {
      expiresAt = (
        f.owner.get(namespace, cleanupKey)!.value as { expiresAt: string }
      ).expiresAt;
      f.clock.now = f.flags.releaseDeadline + 1;
      f.change({ status: "open" });
      attempts.push(await f.invoke("issue.claim", { id: "sample-1" }));
      f.clock.now =
        f.flags.releaseDeadline + providers.processCleanupBudgetMs();
      attempts.push(await f.invoke("issue.claim", { id: "sample-1" }));
    };
    const released = await f.invoke("lane.release", { id: "sample-1" });
    expect(released.ok).toBe(false);
    expect(attempts).toHaveLength(2);
    expect(Date.parse(expiresAt)).toBeGreaterThan(
      f.flags.releaseDeadline + providers.processCleanupBudgetMs(),
    );
    for (const claimed of attempts) {
      expect(claimed).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT", retry: "reconcile_first" },
      });
      if (claimed.ok) throw new Error("Claim succeeded during pending removal");
      expect(claimed.error.message).toContain(expiresAt);
      expect(claimed.error.message).toMatch(/expire.*wait/i);
    }
    expect(f.flags.present).toBe(true);
    expect(JSON.parse(f.files.get("forge-lanes.json")!)).toHaveLength(1);
    expect(f.owner.lease(namespace, "issue:work-1")).toBeUndefined();
    expect(cleanupHeld(f)).toBe(true);
    f.clock.now = Date.parse(expiresAt) + 1;
    expect((await f.invoke("issue.claim", { id: "sample-1" })).ok).toBe(true);
  } finally {
    await f.close();
  }
}, 30_000);

for (const outcome of ["unconfirmed result", "TREE_KILL_FAILED"] as const) {
  test(`cleanup keeps its reservation until TTL after ${outcome}`, async () => {
    const f = await fixture();
    try {
      f.flags.failRemove = true;
      f.flags.removeConfirmed = false;
      if (outcome === "TREE_KILL_FAILED") f.flags.removeError = outcome;
      const released = await f.invoke("lane.release", { id: "sample-1" });
      expect(released.ok).toBe(false);
      expect(cleanupHeld(f)).toBe(true);
      expect(f.flags.present).toBe(true);
      expect(JSON.parse(f.files.get("forge-lanes.json")!)).toHaveLength(1);
      f.change({ status: "open" });
      expect(await f.invoke("issue.claim", { id: "sample-1" })).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT", retry: "reconcile_first" },
      });
      const { expiresAt } = f.owner.get(namespace, cleanupKey)!.value as {
        expiresAt: string;
      };
      f.clock.now = Date.parse(expiresAt) + 1;
      expect((await f.invoke("issue.claim", { id: "sample-1" })).ok).toBe(true);
    } finally {
      await f.close();
    }
  }, 30_000);
}

test("a live state cleanup reservation refuses claiming an open issue without new file effects", async () => {
  const f = await fixture();
  try {
    f.change({ status: "open" });
    f.owner.put(
      namespace,
      cleanupKey,
      { expiresAt: new Date(f.clock.now + 1000).toISOString() },
      actor,
      { expectRevision: 0 },
    );
    const claimed = await f.invoke("issue.claim", { id: "sample-1" });
    expect(claimed).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT", retry: "reconcile_first" },
    });
    if (claimed.ok) throw new Error("Claim succeeded during cleanup");
    expect(claimed.error.message).toMatch(/cleanup/i);
    expect(f.owner.lease(namespace, "issue:work-1")).toBeUndefined();
    expect(f.calls).toEqual([]);
    expect(f.mutations).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("an abandoned state cleanup reservation expires and allows claim without manual recovery", async () => {
  const f = await fixture();
  try {
    f.change({ status: "open" });
    f.owner.put(
      namespace,
      cleanupKey,
      { expiresAt: new Date(f.clock.now + 1000).toISOString() },
      actor,
      { expectRevision: 0 },
    );
    const blocked = await f.invoke("issue.claim", { id: "sample-1" });
    expect(blocked).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT", retry: "reconcile_first" },
    });
    f.clock.now += 1001;
    const claimed = await f.invoke("issue.claim", { id: "sample-1" });
    expect(claimed.ok, JSON.stringify(claimed)).toBe(true);
    expect(f.owner.lease(namespace, "issue:work-1")?.holder).toEqual({
      actor,
      session,
    });
    expect(f.calls).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("claim revokes its new lease when cleanup reserves during acquisition", async () => {
  const f = await fixture();
  const acquire = StateOwner.prototype.acquire.bind(f.owner);
  const injected = spyOn(StateOwner.prototype, "acquire").mockImplementation(
    (...args: Parameters<typeof acquire>) => {
      const lease = acquire(...args);
      f.owner.put(
        namespace,
        cleanupKey,
        { expiresAt: new Date(f.clock.now + 1000).toISOString() },
        actor,
        { expectRevision: 0 },
      );
      return lease;
    },
  );
  try {
    f.change({ status: "open" });
    const claimed = await f.invoke("issue.claim", { id: "sample-1" });
    expect(claimed).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT", retry: "reconcile_first" },
    });
    expect(f.owner.lease(namespace, "issue:work-1")?.releasedAt).toBeDefined();
  } finally {
    injected.mockRestore();
    await f.close();
  }
}, 30_000);

const lsFilesLimit = 33_554_432,
  defaultLimit = 262_144,
  tooMany = "Too many tracked files to verify flags; release the lane by hand";
const clean = (bytes: number) =>
  "H clean-file-name.txt\0".repeat(Math.ceil(bytes / 22));

test("release proceeds when a clean ls-files reply exceeds the default git output cap", async () => {
  const f = await fixture();
  try {
    f.flags.indexEntries = clean(defaultLimit * 2);
    expect(f.flags.indexEntries.length).toBeGreaterThan(defaultLimit);
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(f.flags.present).toBe(false);
    expect(JSON.parse(f.files.get("forge-lanes.json")!)).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("release refuses a flagged entry placed after the first default-cap bytes", async () => {
  const f = await fixture();
  try {
    f.flags.indexEntries = `${clean(defaultLimit * 2)}h hidden.txt\0`;
    const before = f.snapshot();
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "INPUT_CONFLICT",
        message:
          "Clear assume-unchanged or skip-worktree flags before releasing the lane",
      },
    });
    expect(f.calls.some((args) => args[0] === "status")).toBe(false);
    expect(f.snapshot()).toBe(before);
    expect(f.mutations).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

for (const mode of ["reported truncation", "output over the cap"] as const) {
  test(`release refuses with the too-many-files message on ${mode}`, async () => {
    const f = await fixture();
    try {
      if (mode === "reported truncation") f.flags.truncateIndex = true;
      else f.flags.indexEntries = `H ${"a".repeat(lsFilesLimit)}\0`;
      const before = f.snapshot();
      const result = await f.invoke("lane.release", { id: "sample-1" });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT", message: tooMany },
      });
      expect(f.calls.some((args) => args[0] === "status")).toBe(false);
      expect(
        f.calls.some((args) => args[0] === "worktree" && args[1] === "remove"),
      ).toBe(false);
      expect(f.snapshot()).toBe(before);
      expect(f.mutations).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30_000);
}

// A reported truncation below the cap with unfinished pipes is incomplete output, not too many files.
test("release names incomplete output when ls-files is truncated below the cap with incomplete evidence", async () => {
  const f = await fixture();
  try {
    f.flags.truncateIndex = true;
    f.flags.evidence = { command: "ls-files", mode: "incomplete" };
    f.flags.indexEntries = "H visible.txt";
    const before = f.snapshot();
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "INPUT_CONFLICT",
        message: "Git output was incomplete; inspect the lane before releasing",
      },
    });
    expect(
      f.calls.some((args) => args[0] === "worktree" && args[1] === "remove"),
    ).toBe(false);
    expect(f.calls.some((args) => args[0] === "status")).toBe(false);
    expect(f.snapshot()).toBe(before);
    expect(f.mutations).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("release keeps the too-many-files message when ls-files is truncated with complete evidence", async () => {
  const f = await fixture();
  try {
    f.flags.truncateIndex = true;
    f.flags.indexEntries = "H visible.txt";
    const before = f.snapshot();
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT", message: tooMany },
    });
    expect(f.snapshot()).toBe(before);
    expect(f.mutations).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("release reports UNAVAILABLE when ls-files times out, even with truncation and incomplete evidence", async () => {
  const f = await fixture();
  try {
    f.flags.timeoutIndex = true;
    f.flags.truncateIndex = true;
    f.flags.evidence = { command: "ls-files", mode: "incomplete" };
    const before = f.snapshot();
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: "Git timed out or exceeded the lane output limit",
      },
    });
    expect(
      f.calls.some((args) => args[0] === "worktree" && args[1] === "remove"),
    ).toBe(false);
    expect(f.snapshot()).toBe(before);
    expect(f.mutations).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("only the ls-files check gets the larger output cap", async () => {
  const f = await fixture();
  try {
    const result = await f.invoke("lane.release", { id: "sample-1" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const flagged = f.limits.filter((row) => row.args[0] === "ls-files");
    expect(flagged).toHaveLength(1);
    expect(flagged[0]!.maxOutputBytes).toBe(lsFilesLimit);
    const others = f.limits.filter((row) => row.args[0] !== "ls-files");
    expect(others.length).toBeGreaterThan(1);
    for (const row of others) expect(row.maxOutputBytes).toBe(defaultLimit);
  } finally {
    await f.close();
  }
}, 30_000);

for (const [command, mode] of [
  ["ls-files", "incomplete"],
  ["status", "incomplete"],
  ["ls-files", "missing"],
  ["status", "missing"],
] as const) {
  test(`release refuses when ${command} output evidence is ${mode}`, async () => {
    const f = await fixture();
    try {
      f.flags.evidence = { command, mode };
      // An unread tail could hold a flagged entry or dirty work; the prefix alone looks clean.
      f.flags.indexEntries = "H visible.txt ";
      const before = f.snapshot();
      const result = await f.invoke("lane.release", { id: "sample-1" });
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: "INPUT_CONFLICT",
          message:
            "Git output was incomplete; inspect the lane before releasing",
        },
      });
      expect(
        f.calls.some((args) => args[0] === "worktree" && args[1] === "remove"),
      ).toBe(false);
      expect(f.snapshot()).toBe(before);
      expect(f.mutations).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30_000);
}
