import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { createStateClient } from "../../../src/assembly/state-client.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { SchemaRegistry } from "../../../src/contract/schema.ts";
import type { BoundContext } from "../../../src/generated/types.ts";
import tracker from "../../../schemas/tracker.json" with { type: "json" };
import { validateWorkRecord } from "../../../src/blocks/work/validation.ts";
import laneCloseInput from "../../../src/blocks/work/schemas/lane-close.input.json" with { type: "json" };

setDefaultTimeout(30_000);
type Handler = (call: {
  input: Record<string, unknown>;
  services: unknown;
  signal: AbortSignal;
  deadline: number;
}) => Promise<unknown>;
let operations: Record<string, Handler>;
const globals = globalThis as Record<string, unknown>;
const previousFail = globals.fail;
beforeAll(() => {
  globals.fail = (code: string, message: string) => {
    throw Object.assign(new Error(code), { detail: message });
  };
  operations = require(
    resolve(import.meta.dirname, "../../../src/blocks/work/entry.cts"),
  ) as typeof operations;
});
afterAll(() => {
  if (previousFail === undefined) delete globals.fail;
  else globals.fail = previousFail;
});

const id = "work-1",
  head = "a".repeat(40),
  merge = "b".repeat(40);
const url = "https://github.com/example/repo/pull/1";
const namespace = "forge/work";
async function fixture(seedLink = true, pullUrl = url) {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  let now = Date.now();
  const owner = new StateOwner(opened.handle.value, { now: () => now });
  owner.initialize();
  const holder = {
    actor: { kind: "agent" as const, id: "worker" },
    session: { id: "lane", device: "device" },
  };
  const context: BoundContext = {
    variant: "leased",
    ...holder,
    project: { id: "project" },
    leaseMode: "held",
    leaseGeneration: 1,
  };
  owner.put(
    namespace,
    `issue:${id}`,
    {
      id,
      title: "Land",
      status: "open",
      labels: [],
      dependsOn: [],
      createdAt: new Date(now).toISOString(),
    },
    holder.actor,
    { expectRevision: 0 },
  );
  if (seedLink)
    owner.put(
      namespace,
      `link:${id}:1`,
      { id, relation: "delivers", url: pullUrl },
      holder.actor,
      { expectRevision: 0 },
    );
  owner.acquire(namespace, `issue:${id}`, holder, 60000, "claim");
  const state = createStateClient({
    owner,
    namespace,
    context,
    write: true,
    requestId: "close",
  });
  const lane = {
    issue: id,
    branch: "feature",
    worktree: "/lane",
    brief: "",
    base: head,
  };
  const files = new Map([["forge-lanes.json", JSON.stringify([lane])]]);
  const flags = {
    present: true,
    branch: true,
    failComment: false,
    failCleanup: false,
    partialRemove: false,
    deniedRemove: false,
    lateWrite: false,
    moved: "",
    moveFailure: "",
    submodule: false,
    localCommit: false,
    retainedModules: false,
    latest: "",
    editOnMove: false,
    denied: false,
    failBranchDelete: false,
    root: "/project",
    leftover: false,
    listed: false,
    held: "",
    vanishRemove: false,
    emptyFails: false,
    lanes: "",
    holder: false,
    run: 0,
    checkout: "",
    prBranch: "",
    localHead: "",
    retained: "",
    origin: "",
    hostname: "",
    sshCommand: "",
    ignored: "",
    indexEntries: "",
    truncateIndex: false,
    lsFilesLimits: [] as number[],
    trash: "/project/.worktrees/.discard-lane-000000",
    sweepLeftover: false,
    sweepMilliseconds: -1,
    ancestor: true,
    prBase: "main",
    prState: "MERGED",
    checkPages: [] as unknown[],
    mergeBase: "match",
    shallow: false,
    calls: [] as string[][],
    privateRefs: new Set<string>(),
    afterFetch: undefined as (() => void) | undefined,
    beforeLandingComment: undefined as (() => void) | undefined,
    duringReceiptCheck: undefined as (() => void) | undefined,
    refuse: false,
  };
  // The handler reads time from this clock; tests never touch the global Date.
  // It is separate from the state clock, so moving it does not expire the lease.
  const time = { value: Date.now() };
  const services = {
    clock: { now: () => time.value },
    state: {
      ...state,
      now: () => now,
      appendLandingComment: (
        ...args: Parameters<typeof state.appendLandingComment>
      ) => {
        flags.beforeLandingComment?.();
        return state.appendLandingComment(...args);
      },
      // The landing note is a numbered write, so the injected failure fires at the numbered-write seam.
      putNext: (...args: Parameters<typeof state.putNext>) => {
        if (args[0].startsWith("comment:")) {
          if (flags.failComment) {
            flags.failComment = false;
            throw new Error("injected landing comment failure");
          }
          flags.beforeLandingComment?.();
        }
        return state.putNext(...args);
      },
    },
    receipts: {
      get: (receipt: string) =>
        receipt === "proof"
          ? { id: receipt, status: "PASS", subject: merge }
          : undefined,
    },
    crypto: {
      randomUUID: () =>
        `00000000-0000-4000-8000-${String(++flags.run).padStart(12, "0")}`,
    },
    files: {
      get root() {
        return flags.root;
      },
      temporaryIndex: () => ({ path: "index.tmp", release() {} }),
      lane: (path: string, lanes: string) => {
        flags.lanes = lanes;
        if (path.includes(".closing-") && path !== flags.moved)
          return "missing" as const;
        if (flags.denied || (path !== lane.worktree && path !== flags.moved))
          throw new Error("EACCES: permission denied");
        if (!flags.present) return "missing" as const;
        if (!flags.leftover) return "worktree" as const;
        return flags.held === "" && !flags.emptyFails
          ? ("empty" as const)
          : ("leftover" as const);
      },
      read: (path: string) => files.get(path),
      write: (path: string, text: string) => {
        files.set(path, text);
      },
      remove: (path: string) => {
        files.delete(path);
      },
      laneDiscard: (
        _path: string,
        _lanes: string,
        entries: readonly string[],
      ) => {
        flags.calls.push(["laneDiscard", ...entries]);
        return flags.trash;
      },
      laneSweep: (path: string, _lanes: string, milliseconds: number) => {
        flags.calls.push(["laneSweep", path]);
        flags.sweepMilliseconds = milliseconds;
        return Promise.resolve(flags.sweepLeftover ? path : undefined);
      },
      inspect(path: string, area: string) {
        if (
          flags.retainedModules &&
          area === "common" &&
          path === "worktrees/lane/modules"
        )
          return { regular: false, executable: false, size: 0 };
      },
      list: (path: string) =>
        path.endsWith("/modules") ? [] : [...files.keys()],
      lock: () => ({ release() {} }),
    },
    environment: { select: () => ({}) },
    process: {
      resolve: (path: string) => ({ kind: "resolved", path }),
      run: (
        _executable: unknown,
        args: string[],
        options?: {
          signal?: AbortSignal;
          stdin?: string;
          env?: Record<string, string>;
          capture?: unknown;
          maxOutputBytes?: number;
        },
      ) => {
        let stdout = "",
          stderr = "",
          exitCode = 0;
        // A cancelled or expired invocation refuses every further process call.
        if (flags.refuse || options?.signal?.aborted)
          return Promise.reject(new Error(`SERVICE_EXPIRED: ${args[0]}`));
        flags.calls.push(args);
        if (
          args[0] === "fetch" &&
          args[2]?.includes(":refs/forge/lane-close/")
        ) {
          flags.privateRefs.add(args[2].split(":")[1]!);
          flags.afterFetch?.();
        }
        if (args.includes("remote.origin.url") || args[1] === "get-url")
          stdout = flags.origin;
        else if (args.includes("core.sshCommand")) stdout = flags.sshCommand;
        else if (args[0] === "-G") stdout = "hostname " + flags.hostname;
        else if (args[0] === "pr") {
          if (args[2] === pullUrl) flags.duringReceiptCheck?.();
          stdout = JSON.stringify({
            state: flags.prState,
            baseRefName: flags.prBase,
            baseRefOid: merge,
            changedFiles: 1,
            mergeStateStatus: "UNKNOWN",
            headRefName: flags.prBranch || lane.branch,
            headRefOid: head,
            mergeCommit: { oid: merge },
            url: pullUrl,
          });
        } else if (args[0] === "api") stdout = JSON.stringify(flags.checkPages);
        else if (args[0] === "log") stdout = flags.retained;
        else if (args[1] === "cat-file") {
          stdout = `tree ${"c".repeat(40)}\nparent ${"d".repeat(40)}\nparent ${head}\n\nFixture merge\n`;
        } else if (args[0] === "worktree" && args[1] === "list")
          stdout =
            "worktree /project\0branch refs/heads/main\0\0" +
            (flags.moveFailure && flags.present
              ? `worktree /lane\0HEAD ${head}\0branch refs/heads/feature\0\0`
              : "") +
            (flags.listed
              ? "worktree /lane\0prunable gitdir file points to non-existent location\0\0"
              : "") +
            (flags.holder
              ? `worktree /elsewhere\0HEAD ${head}\0branch refs/heads/feature\0\0`
              : "");
        else if (
          args[0] === "for-each-ref" &&
          args[2]?.startsWith("refs/forge/")
        )
          stdout = [...flags.privateRefs].join("\n");
        else if (args[0] === "for-each-ref")
          stdout = !flags.branch
            ? ""
            : args[1]?.includes("%(objectname)")
              ? `${args[2]} ${flags.localHead || head}`
              : args[2]!;
        else if (
          args[0] === "rev-parse" &&
          args[1] === "--is-shallow-repository"
        )
          stdout = String(flags.shallow);
        else if (args[0] === "write-tree")
          stdout = flags.moved && flags.editOnMove ? merge : head;
        else if (args[0] === "rev-parse" && args[1]?.endsWith("^{tree}"))
          stdout = [head, head, head].join("\n");
        else if (args[0] === "rev-parse" && args.includes("--git-path"))
          stdout =
            (flags.localHead || head) +
            (args.includes("--symbolic-full-name")
              ? "\nrefs/heads/" + (flags.checkout || lane.branch)
              : "") +
            "\n/repo/.git/worktrees/lane/modules";
        else if (args[0] === "rev-parse") stdout = flags.localHead || head;
        else if (args.includes("refs/remotes/origin/HEAD"))
          stdout = "refs/remotes/origin/main";
        else if (args.includes("symbolic-ref"))
          stdout = flags.checkout || lane.branch;
        else if (args[0] === "merge-base" && args[1] !== "--is-ancestor") {
          if (flags.mergeBase === "match") stdout = args[1]!;
          else if (flags.mergeBase === "other") stdout = "c".repeat(40);
          else if (flags.mergeBase === "none") exitCode = 1;
        } else if (args[0] === "merge-base") exitCode = flags.ancestor ? 0 : 1;
        else if (args[0] === "-C" && flags.denied) {
          exitCode = 128;
          stderr = "fatal: cannot change to '/lane': Permission denied";
        } else if (args[0] === "-C") {
          stdout = flags.leftover ? "true\n.worktrees/lane/\n" : "true\n\n";
          if (!flags.present) exitCode = 1;
        } else if (
          args.includes("rev-list") &&
          args.includes("--remotes") &&
          flags.localCommit
        )
          stdout = head;
        else if (args[0] === "ls-files") {
          if (options?.maxOutputBytes !== undefined)
            flags.lsFilesLimits.push(options.maxOutputBytes);
          stdout =
            flags.submodule && args.includes("--stage")
              ? `160000 ${head} 0\tmodule\0`
              : flags.moved && flags.editOnMove && options?.env?.GIT_INDEX_FILE
                ? "100644 " + merge + " 0\tdraft\0"
                : flags.indexEntries;
        } else if (args[0] === "status" && args.includes("--ignored"))
          stdout = flags.ignored;
        else if (args[0] === "worktree") {
          if (args[1] === "move") {
            if (flags.moveFailure !== "held") flags.moved = args[3]!;
            if (flags.moveFailure === "interrupted")
              throw new Error("stopped after rename");
            if (flags.moveFailure) exitCode = 1;
          } else if (
            (flags.submodule || flags.retainedModules) &&
            !args.includes("--force")
          )
            exitCode = 1;
          else if (flags.lateWrite && args.includes("--force")) {
            flags.latest = args.at(-1) === lane.worktree ? "" : "draft";
            flags.present = false;
          } else if (flags.lateWrite && !args.includes("--force")) {
            exitCode = 128;
            stderr = "fatal: worktree contains modified or untracked files";
          } else if (flags.deniedRemove) {
            flags.denied = true;
            exitCode = 128;
            stderr = "fatal: '/lane' is locked";
          } else if (flags.vanishRemove) {
            flags.present = false;
            exitCode = 255;
            stderr = "error: failed to delete '/lane/.git': Permission denied";
          } else if (flags.partialRemove) {
            flags.leftover = true;
            exitCode = 255;
            stderr = "error: failed to delete '/lane': Permission denied";
          } else if (flags.failCleanup) exitCode = 1;
          else flags.present = false;
        } else if (args[0] === "update-ref") {
          if (args[2]?.startsWith("refs/forge/lane-close/"))
            flags.privateRefs.delete(args[2]);
          else if (flags.failBranchDelete) exitCode = 1;
          else flags.branch = false;
        }
        const evidence = (text: string) => ({
          head: Buffer.from(text).toString("base64"),
          tail: "",
          totalBytes: Buffer.byteLength(text),
          encoding: "base64",
          digest: "",
          complete: true,
        });
        return Promise.resolve({
          stdout,
          exitCode,
          stderr,
          signal: null,
          timedOut: false,
          truncated: flags.truncateIndex && args[0] === "ls-files",
          ...(options?.capture
            ? {
                outputEvidence: {
                  stdout: evidence(stdout),
                  stderr: evidence(stderr),
                },
              }
            : {}),
        });
      },
    },
  };
  const close = (
    extra = {},
    call: { signal?: AbortSignal; deadline?: number } = {},
  ) =>
    operations["lane.close"]!({
      input: { id, pr: 1, receipt: "proof", ...extra },
      services,
      signal: call.signal ?? new AbortController().signal,
      deadline: call.deadline ?? Number.MAX_SAFE_INTEGER,
    });
  const comments = () => owner.list(namespace, `comment:${id}:`);
  return {
    owner,
    state,
    holder,
    context,
    lane,
    files,
    flags,
    time,
    services,
    close,
    comments,
    expire: () => {
      now = Date.parse(state.lease(`issue:${id}`)!.expiresAt) + 1;
    },
    now: () => now,
    dispose: () => opened.handle.close(),
  };
}

test("lane close refuses an oversized close before writing a delivery link or landing", async () => {
  const f = await fixture(false);
  try {
    const key = `issue:${id}`;
    const row = f.state.get(key)!;
    const value = {
      ...(row.value as object),
      body: "",
      actualFiles: Array(1024).fill(`src/${"x".repeat(753)}`),
    };
    const show = () =>
      operations["issue.show"]!({
        input: { id },
        services: { state: f.state },
        signal: new AbortController().signal,
        deadline: Number.MAX_SAFE_INTEGER,
      });
    f.state.put(key, value, { expectRevision: row.revision });
    value.body = "x".repeat(
      786_425 - Buffer.byteLength(JSON.stringify(await show())),
    );
    f.state.put(key, value, { expectRevision: row.revision + 1 });
    const before = f.owner.export();
    const files = [...f.files];
    expect(Buffer.byteLength(JSON.stringify(await show()))).toBe(786_425);
    await expect(f.close()).rejects.toThrow("LIMIT_EXCEEDED");
    expect([f.owner.export(), [...f.files]]).toEqual([before, files]);
  } finally {
    await f.dispose();
  }
});

test("keep-open refuses a close accepted during merge verification", async () => {
  const f = await fixture();
  try {
    const key = `issue:${id}`;
    const row = f.state.get(key)!;
    const closed = {
      ...(row.value as object),
      status: "closed",
      receipt: "proof",
    };
    f.flags.afterFetch = () => {
      f.state.put(key, closed, { expectRevision: row.revision });
    };
    await expect(f.close({ keepOpen: true })).rejects.toThrow("INPUT_CONFLICT");
    expect(f.state.get(key)?.value).toEqual(closed);
    expect(f.flags.present).toBe(true);
    expect(f.comments()).toEqual([]);
  } finally {
    await f.dispose();
  }
});

function freeze(f: Awaited<ReturnType<typeof fixture>>) {
  f.owner.put(
    namespace,
    "autopilot:global",
    { stopped: {}, frozen: new Date(f.now()).toISOString() },
    f.holder.actor,
    { expectRevision: 0 },
  );
  return f.owner.events(namespace);
}

for (const recovery of [false, true]) {
  test(`freeze wins before ${recovery ? "recovering" : "appending"} a lane close comment`, async () => {
    const f = await fixture();
    try {
      if (recovery) {
        f.flags.failComment = true;
        await expect(f.close()).rejects.toThrow(
          "injected landing comment failure",
        );
        f.state.release(`issue:${id}`);
      }
      let events: ReturnType<typeof freeze> = [];
      f.flags.beforeLandingComment = () => {
        events = freeze(f);
      };
      await expect(f.close()).rejects.toMatchObject({
        error: { code: "REVISION_CONFLICT" },
      });
      expect(f.comments()).toHaveLength(0);
      expect(
        f.owner.get(namespace, `allocation:comment:${id}:`),
      ).toBeUndefined();
      expect(f.owner.events(namespace)).toEqual(events);
    } finally {
      await f.dispose();
    }
  });
}

test("freeze during receipt validation leaves no landing record", async () => {
  const f = await fixture();
  try {
    let events: ReturnType<typeof freeze> = [];
    f.flags.duringReceiptCheck = () => {
      events = freeze(f);
    };
    await expect(f.close()).rejects.toMatchObject({
      error: { code: "REVISION_CONFLICT" },
    });
    expect(f.owner.get(namespace, `landing:${id}:1`)).toBeUndefined();
    expect(f.owner.events(namespace)).toEqual(events);
  } finally {
    await f.dispose();
  }
});

test("competing keep-open validates without selection while a real lane close refuses", async () => {
  for (const keepOpen of [false, true]) {
    const f = await fixture();
    try {
      f.owner.put(
        namespace,
        `slots:${id}`,
        { count: 2, next: 0 },
        f.holder.actor,
        { expectRevision: 0 },
      );
      if (keepOpen) await f.close({ keepOpen });
      else await expect(f.close()).rejects.toThrow("INPUT_CONFLICT");
      expect(f.owner.get(namespace, `issue:${id}`)?.value).toMatchObject({
        status: "open",
      });
      expect(f.owner.get(namespace, `selection:${id}`)).toBeUndefined();
      if (!keepOpen) {
        expect(f.flags.present).toBe(true);
        expect(f.flags.branch).toBe(true);
        expect(JSON.parse(f.files.get("forge-lanes.json")!)).toEqual([f.lane]);
      }
    } finally {
      await f.dispose();
    }
  }
}, 10000);

test("a forged close journal without a fenced landing record cannot authorize cleanup", async () => {
  const f = await fixture();
  try {
    f.owner.put(
      namespace,
      `issue:${id}`,
      {
        ...(f.owner.get(namespace, `issue:${id}`)!.value as object),
        status: "closed",
        receipt: "proof",
      },
      f.holder.actor,
      { expectRevision: 1 },
    );
    f.files.set(
      `forge-lane-close-${id}.json`,
      JSON.stringify({
        pr: 1,
        receipt: "proof",
        keepOpen: false,
        dropped: "",
        branch: f.lane.branch,
        worktree: f.lane.worktree,
        head,
        mergeCommit: merge,
        claimed: true,
      }),
    );
    f.state.release(`issue:${id}`);
    f.owner.put(
      namespace,
      `comment:${id}:1`,
      {
        id,
        body: `PR #1 landed: ${url}\nMerge commit: ${merge}\nReceipt: proof`,
      },
      f.holder.actor,
      { expectRevision: 0 },
    );
    await expect(f.close()).rejects.toThrow();
    expect(f.flags.present).toBe(true);
    expect(f.flags.branch).toBe(true);
    expect(f.comments()).toHaveLength(1);
  } finally {
    await f.dispose();
  }
});

for (const end of ["release", "expire"] as const) {
  test(`a missing landing comment recovers after claim ${end} exactly once`, async () => {
    const f = await fixture();
    try {
      f.flags.failComment = true;
      await expect(f.close()).rejects.toThrow(
        "injected landing comment failure",
      );
      expect(f.owner.get(namespace, `issue:${id}`)!.value).toMatchObject({
        status: "closed",
      });
      expect(f.comments()).toHaveLength(0);
      if (end === "release") f.state.release(`issue:${id}`);
      else {
        f.expire();
        expect(
          Date.parse(f.state.lease(`issue:${id}`)!.expiresAt),
        ).toBeLessThan(f.now());
      }
      f.flags.failCleanup = true;
      await expect(f.close()).rejects.toThrow();
      expect(f.comments()).toHaveLength(1);
      f.flags.failCleanup = false;
      await f.close();
      expect(f.comments()).toHaveLength(1);
      expect((f.comments()[0]!.value as { body: string }).body).toContain(
        "PR #1 landed:",
      );
      expect(f.flags.present).toBe(false);
      expect(f.flags.branch).toBe(false);
    } finally {
      await f.dispose();
    }
  });
}

test("a worktree remove that git still lists refuses before the branch delete, and a nonempty leftover stays pending until emptied", async () => {
  const f = await fixture();
  try {
    f.flags.partialRemove = true;
    f.flags.listed = true;
    await expect(f.close()).rejects.toThrow("INPUT_CONFLICT");
    expect(
      (f.owner.get(namespace, `issue:${id}`)?.value as { status: string })
        .status,
    ).toBe("closed");
    expect(f.flags.branch).toBe(true);
    expect(
      f.flags.calls.some(
        (args) => args[0] === "update-ref" && args[2] === "refs/heads/feature",
      ),
    ).toBe(false);
    expect(f.files.get("forge-lanes.json")).toContain('"/lane"');
    f.flags.partialRemove = false;
    f.flags.listed = false;
    f.flags.held = "!! .worktrees/lane/held.txt\0";
    const retry = await refusal(() => f.close());
    expect(retry.code).toBe("INPUT_CONFLICT");
    expect(retry.message).toContain("not proven empty");
    expect(retry.observed?.next).toEqual([resume]);
    expect(f.flags.branch).toBe(true);
    expect(f.files.get("forge-lanes.json")).toContain('"/lane"');
    expect(
      [...f.files.keys()].some((path) => path.startsWith("forge-lane-close-")),
    ).toBe(true);
    f.flags.held = "";
    expect(await f.close()).toMatchObject({
      issue: id,
      status: "closed",
      removed: true,
      leftover: {
        path: "[lane path]",
        empty: true,
        next: [["rmdir", "[lane path]"]],
      },
    });
    expect(f.flags.branch).toBe(false);
    expect(f.files.get("forge-lanes.json")).not.toContain('"/lane"');
    expect(f.comments()).toHaveLength(1);
  } finally {
    await f.dispose();
  }
}, 30000);

test("a lane directory git cannot read after a refused remove keeps the branch, registry row and journal", async () => {
  const f = await fixture();
  try {
    const kept = () => {
      expect(f.flags.branch).toBe(true);
      expect(f.files.get("forge-lanes.json")).toContain('"/lane"');
      expect(
        [...f.files.keys()].some((path) =>
          path.startsWith("forge-lane-close-"),
        ),
      ).toBe(true);
    };
    f.flags.deniedRemove = true;
    f.flags.listed = true;
    await expect(f.close()).rejects.toThrow("INPUT_CONFLICT");
    kept();
    f.flags.deniedRemove = false;
    f.flags.listed = false;
    await expect(f.close()).rejects.toThrow("INPUT_CONFLICT");
    kept();
    f.flags.denied = false;
    expect(await f.close()).toMatchObject({ status: "closed", removed: true });
    expect(f.flags.present).toBe(false);
    expect(f.flags.branch).toBe(false);
    expect(f.files.get("forge-lanes.json")).not.toContain('"/lane"');
    expect(f.comments()).toHaveLength(1);
  } finally {
    await f.dispose();
  }
}, 30000);

test("a retry from another worktree finishes cleanup after the lane directory was removed and the branch delete failed", async () => {
  const f = await fixture();
  try {
    f.flags.failBranchDelete = true;
    await expect(f.close()).rejects.toThrow("INPUT_CONFLICT");
    expect(f.flags.present).toBe(false);
    expect(f.flags.branch).toBe(true);
    f.flags.failBranchDelete = false;
    f.flags.root = "/other";
    const result = (await f.close()) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "closed", removed: true });
    expect(result.leftover).toBeUndefined();
    expect(f.flags.lanes).toBe("/project/.worktrees");
    expect(f.flags.branch).toBe(false);
    expect(f.files.get("forge-lanes.json")).not.toContain('"/lane"');
    expect(
      [...f.files.keys()].some((path) => path.startsWith("forge-lane-close-")),
    ).toBe(false);
    expect(f.comments()).toHaveLength(1);
  } finally {
    await f.dispose();
  }
}, 30000);

for (const scenario of [
  "edited",
  "empty index",
  "two batches",
  "short reply",
]) {
  test(
    "set aside Git integration batches raw files with " + scenario,
    async () => {
      const f = await fixture();
      const dir = mkdtempSync(resolve(tmpdir(), "lane-hash-"));
      const index = resolve(dir, ".git/snapshot");
      const git = (args: string[], stdin = "", temporary = false) =>
        execFileSync("git", args, {
          cwd: dir,
          input: stdin,
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, ...(temporary && { GIT_INDEX_FILE: index }) },
        });
      try {
        git(["init", "-q"]);
        git(["config", "core.autocrlf", "false"]);
        git(["config", "core.safecrlf", "false"]);
        git(["config", "filter.cleaner.clean", "git stripspace"]);
        const names = ["-dash.txt", "two words.txt", "l'été.txt", "日本.txt"];
        if (process.platform !== "win32")
          names.push('a"b.txt', "line\nbreak.txt");
        if (scenario === "two batches")
          for (let i = 0; i < 100; i++) names.push("x".repeat(85) + i + ".txt");
        writeFileSync(
          resolve(dir, ".gitattributes"),
          "*.txt text eol=lf\n-dash.txt filter=cleaner\n",
        );
        for (const name of names)
          writeFileSync(resolve(dir, name), "original\n");
        if (scenario !== "empty index") git(["add", "-A"]);
        const entries = git(["ls-files", "--stage", "-z"]).toString();
        const bytes = (name: string) => Buffer.from(name + "   \r\n");
        for (const name of names)
          writeFileSync(resolve(dir, name), bytes(name));
        const run = f.services.process.run;
        const limit = scenario === "two batches" ? 2 : 1;
        const snapshots: { hashes: number; updates: number }[] = [];
        const trees: string[] = [];
        f.services.files.temporaryIndex = () => {
          expect(existsSync(index)).toBe(false);
          snapshots.push({ hashes: 0, updates: 0 });

          return { path: index, release: () => rmSync(index, { force: true }) };
        };
        Object.assign(f.services.files, { safeLanePath: () => true });
        f.services.process.run = async (exe, args, options) => {
          const reply = await run(exe, args, options);
          const snapshot = snapshots.at(-1);
          if (
            args[0] === "ls-files" &&
            (args.includes("--modified") || args.includes("--stage"))
          )
            reply.stdout = git(
              args,
              "",
              !!options?.env?.GIT_INDEX_FILE,
            ).toString();
          else if (
            snapshot &&
            args[0] === "hash-object" &&
            args.includes("-w")
          ) {
            if (++snapshot.hashes > limit) return { ...reply, exitCode: 1 };
            reply.stdout = git(args).toString();
            if (scenario === "short reply")
              reply.stdout = reply.stdout.slice(reply.stdout.indexOf("\n") + 1);
          } else if (
            snapshot &&
            args[0] !== "diff" &&
            options?.env?.GIT_INDEX_FILE
          ) {
            if (args[0] === "update-index" && snapshot.hashes)
              snapshot.updates++;
            reply.stdout = git(args, options.stdin, true).toString();
            if (args[0] === "write-tree") trees.unshift(reply.stdout.trim());
          } else if (args[0] === "rev-parse" && args[1]?.endsWith("^{tree}"))
            reply.stdout = [...trees, head].join("\n");
          return reply;
        };
        const close = () => f.close({ setAside: true });
        if (scenario === "short reply") {
          const before = [f.owner.export(), [...f.files]];
          expect((await refusal(close)).code).toBe("INPUT_CONFLICT");
          expect([f.owner.export(), [...f.files]]).toEqual(before);
          expect(f.flags.present).toBe(true);
          for (const name of names)
            expect(readFileSync(resolve(dir, name))).toEqual(bytes(name));
          expect(f.flags.calls.some((a) => a[0] === "commit-tree")).toBe(false);
          expect(snapshots).toEqual([{ hashes: 1, updates: 0 }]);
        } else {
          expect(await close()).toMatchObject({ removed: true });

          expect(snapshots.length).toBeGreaterThan(0);
          for (const [i, snapshot] of snapshots.entries())
            expect(snapshot).toEqual({
              hashes: limit,
              updates: i === 0 ? limit : 0,
            });
          const listing = git(["ls-tree", "-z", trees[0]!])
            .toString()
            .split("\0");
          const hashes = git(["hash-object", "--no-filters", "--", ...names])
            .toString()
            .trim()
            .split(/\r?\n/);
          for (const [i, name] of names.entries())
            expect(listing).toContain("100644 blob " + hashes[i] + "\t" + name);
        }
        expect(git(["ls-files", "--stage", "-z"]).toString()).toBe(entries);
        expect(existsSync(index)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        await f.dispose();
      }
    },
    30000,
  );
}
test("a held lane can be set aside in place", async () => {
  const f = await fixture();
  try {
    f.flags.moveFailure = "held";
    expect(await f.close({ setAside: true })).toMatchObject({ removed: true });
  } finally {
    await f.dispose();
  }
});

test("an interruption after rename names the surviving folder on retry", async () => {
  const f = await fixture();
  try {
    f.flags.moveFailure = "interrupted";
    await f.close({ setAside: true }).catch(() => undefined);
    expect(f.flags.moved).toContain(".closing-");
    const error = await refusal(() => f.close({ setAside: true }));
    expect(error.message).toContain(f.flags.moved.slice("/project/".length));
    expect(f.flags.calls.some((args) => args[1] === "remove")).toBe(false);
  } finally {
    await f.dispose();
  }
});

test("a local submodule branch stops close before any discard or landing", async () => {
  const f = await fixture();
  try {
    f.flags.submodule = f.flags.localCommit = true;
    f.flags.ignored = "!! node_modules/\0";
    expect((await refusal(() => f.close())).message).toContain("module: push");
    expect(f.flags.present).toBe(true);
    expect(f.comments()).toHaveLength(0);
  } finally {
    await f.dispose();
  }
});

test("a plain close with ignored files can remove a submodule", async () => {
  const f = await fixture();
  try {
    f.flags.submodule = true;
    f.flags.ignored = "!! node_modules/\0";
    expect(await f.close()).toMatchObject({ removed: true });
  } finally {
    await f.dispose();
  }
});

test("a plain close with ignored files can remove retained submodule data after the gitlink is gone", async () => {
  const f = await fixture();
  try {
    f.flags.retainedModules = true;
    f.flags.ignored = "!! node_modules/\0";
    expect(await f.close()).toMatchObject({ removed: true });
  } finally {
    await f.dispose();
  }
});

test("set aside rechecks the moved files before allowing removal", async () => {
  const f = await fixture();
  try {
    f.flags.editOnMove = true;
    const error = await refusal(() => f.close({ setAside: true }));
    expect(error.message).toContain("could not be verified");
    expect(
      f.flags.calls.some(
        (args) => args[0] === "worktree" && args[1] === "remove",
      ),
    ).toBe(false);
    expect(f.flags.privateRefs.size).toBe(0);
  } finally {
    await f.dispose();
  }
});
test("set aside never sends the live writer path to forced removal", async () => {
  const f = await fixture();
  try {
    f.flags.lateWrite = true;
    await f.close({ setAside: true });
    expect(f.flags.latest).toBe("draft");
    expect(f.flags.privateRefs.size).toBe(0);
  } finally {
    await f.dispose();
  }
});

test("a last-minute write after ignored files move keeps the lane and releases the fetch ref", async () => {
  const f = await fixture();
  try {
    f.flags.ignored = "!! node_modules/\0";
    f.flags.lateWrite = true;
    const error = await refusal(() => f.close());
    expect(error.message).toContain("modified or untracked");
    expect(f.flags.present).toBe(true);
    expect(f.flags.privateRefs.size).toBe(0);
  } finally {
    await f.dispose();
  }
});

test("lane close moves ignored trees aside and sweeps the trash after the worktree removal", async () => {
  const f = await fixture();
  try {
    f.flags.ignored = "!! node_modules/\0!! cloud/\0";
    expect(await f.close({ discardIgnored: true })).toMatchObject({
      removed: true,
      discarded: ["node_modules/", "cloud/"],
    });
    const discard = f.flags.calls.findIndex(
      (args) => args[0] === "laneDiscard",
    );
    const removal = f.flags.calls.findIndex(
      (args) => args[0] === "worktree" && args[1] === "remove",
    );
    const sweep = f.flags.calls.findIndex((args) => args[0] === "laneSweep");
    expect(discard).toBeGreaterThanOrEqual(0);
    expect(removal).toBeGreaterThan(discard);
    expect(sweep).toBeGreaterThan(removal);
    expect(f.flags.calls[discard]).toEqual([
      "laneDiscard",
      "node_modules/",
      "cloud/",
    ]);
    expect(f.flags.calls[removal]).toEqual(["worktree", "remove", "/lane"]);
    expect(f.flags.privateRefs.size).toBe(0);
    expect(f.flags.calls[sweep]).toEqual(["laneSweep", f.flags.trash]);
  } finally {
    await f.dispose();
  }
});

test("a trash directory still deleting past the deadline lands as a leftover rmdir", async () => {
  const f = await fixture();
  try {
    f.flags.ignored = "!! node_modules/\0";
    f.flags.sweepLeftover = true;
    const result = (await f.close({ discardIgnored: true })) as {
      removed: boolean;
      leftover?: { path: string; empty: boolean; next: string[][] };
    };
    expect(result).toMatchObject({ removed: true });
    expect(result.leftover).toMatchObject({
      path: ".worktrees/.discard-lane-000000",
      empty: false,
      next: [["rmdir", ".worktrees/.discard-lane-000000"]],
    });
  } finally {
    await f.dispose();
  }
});

test("a nearly exhausted deadline cuts the trash sweep budget to zero and still warns with the leftover path", async () => {
  const f = await fixture();
  try {
    f.flags.ignored = "!! node_modules/\0";
    f.flags.sweepLeftover = true;
    const result = (await f.close(
      { discardIgnored: true },
      { deadline: f.time.value + 30_000 },
    )) as { removed: boolean; leftover?: { next: string[][] } };
    expect(result).toMatchObject({ removed: true });
    expect(f.flags.sweepMilliseconds).toBe(0);
    expect(result.leftover?.next).toEqual([
      ["rmdir", ".worktrees/.discard-lane-000000"],
    ]);
  } finally {
    await f.dispose();
  }
});

test("a protected ignored path still refuses lane close without --discard-ignored", async () => {
  const f = await fixture();
  try {
    f.flags.ignored = "!! keep.env\0";
    const error = await refusal(() => f.close());
    expect(error.code).toBe("INPUT_CONFLICT");
    expect(error.message).toContain("keep.env");
    expect(f.flags.calls.some((args) => args[0] === "laneDiscard")).toBe(false);
    expect(f.flags.present).toBe(true);
    expect(f.flags.branch).toBe(true);
  } finally {
    await f.dispose();
  }
});

test("hidden index flags refuse before ignored files, cap the list at five paths and use the index output limit", async () => {
  const f = await fixture();
  try {
    f.flags.indexEntries =
      "H ok.txt\0S a.txt\0h b.txt\0S c.txt\0h d.txt\0S e.txt\0h f.txt\0S g.txt\0";
    f.flags.ignored = "!! keep.env\0";
    const error = await refusal(() => f.close());
    expect(error.code).toBe("INPUT_CONFLICT");
    expect(error.message).toBe(
      "Clear assume-unchanged or skip-worktree flags before closing the lane: a.txt, b.txt, c.txt, d.txt, e.txt and 2 more",
    );
    expect(f.flags.lsFilesLimits).toEqual([33554432]);
    expect(
      f.flags.calls.some(
        (args) => args[0] === "status" && args.includes("--ignored"),
      ),
    ).toBe(false);
    expect(f.flags.present).toBe(true);
    expect(f.flags.branch).toBe(true);
    expect(f.comments()).toEqual([]);
    expect(
      (f.owner.get(namespace, `issue:${id}`)?.value as { status: string })
        .status,
    ).toBe("open");
  } finally {
    await f.dispose();
  }
});

test("an oversized ls-files reply refuses lane close instead of skipping the hidden-flags check", async () => {
  const f = await fixture();
  try {
    f.flags.truncateIndex = true;
    const error = await refusal(() => f.close());
    expect(error.code).toBe("UNAVAILABLE");
    expect(f.flags.lsFilesLimits).toEqual([33554432]);
    expect(f.flags.present).toBe(true);
    expect(f.flags.branch).toBe(true);
    expect(f.comments()).toEqual([]);
    expect(
      (f.owner.get(namespace, `issue:${id}`)?.value as { status: string })
        .status,
    ).toBe("open");
  } finally {
    await f.dispose();
  }
});

test("a hidden index flag added before removal refuses on the second clean check", async () => {
  const f = await fixture();
  try {
    f.flags.beforeLandingComment = () => {
      f.flags.indexEntries = "S late.txt\0";
    };
    const error = await refusal(() => f.close());
    expect(error.code).toBe("INPUT_CONFLICT");
    expect(error.message).toBe(
      "Clear assume-unchanged or skip-worktree flags before closing the lane: late.txt",
    );
    expect(f.flags.lsFilesLimits).toEqual([33554432, 33554432]);
    expect(f.flags.present).toBe(true);
    expect(
      f.flags.calls.some(
        (args) => args[0] === "worktree" && args[1] === "remove",
      ),
    ).toBe(false);
    expect(f.flags.calls.some((args) => args[0] === "laneDiscard")).toBe(false);
  } finally {
    await f.dispose();
  }
});

async function refusal(close: () => Promise<unknown>) {
  const previous = globals.fail;
  globals.fail = (code: string, message: string) => {
    throw Object.assign(new Error(code), { error: { code, message } });
  };
  try {
    await close();
  } catch (error) {
    return (
      error as {
        error: {
          code: string;
          message: string;
          observed?: { next: string[][] };
        };
      }
    ).error;
  } finally {
    globals.fail = previous;
  }
  throw new Error("expected a refusal");
}
const resume = [
  "forge",
  "lane",
  "close",
  id,
  "--pr",
  "1",
  "--receipt",
  "<receipt>",
];

test("a leftover whose emptiness read fails stays pending, and only a proven empty one gets rmdir", async () => {
  const f = await fixture();
  try {
    f.flags.partialRemove = true;
    f.flags.emptyFails = true;
    const error = await refusal(() => f.close());
    expect(error.code).toBe("INPUT_CONFLICT");
    expect(error.message).toContain("not proven empty");
    expect(error.observed?.next).toEqual([resume]);
    expect(f.flags.branch).toBe(true);
    expect(f.files.get("forge-lanes.json")).toContain('"/lane"');
    expect(
      [...f.files.keys()].some((path) => path.startsWith("forge-lane-close-")),
    ).toBe(true);
    f.flags.emptyFails = false;
    expect(await f.close()).toMatchObject({
      status: "closed",
      removed: true,
      leftover: {
        path: "[lane path]",
        empty: true,
        next: [["rmdir", "[lane path]"]],
      },
    });
    expect(f.flags.branch).toBe(false);
    expect(f.files.get("forge-lanes.json")).not.toContain('"/lane"');
  } finally {
    await f.dispose();
  }
}, 30000);

test("a lane git still lists gets worktree remove when its directory is gone, and prune with a warning when it is left", async () => {
  for (const vanished of [true, false]) {
    const f = await fixture();
    try {
      f.flags.listed = true;
      if (vanished) f.flags.vanishRemove = true;
      else f.flags.partialRemove = true;
      const error = await refusal(() => f.close());
      expect(error.code).toBe("INPUT_CONFLICT");
      expect(error.observed?.next).toEqual([
        vanished
          ? ["git", "worktree", "remove", "[lane path]"]
          : ["git", "worktree", "prune"],
        resume,
      ]);
      if (vanished) expect(error.message).not.toContain("prune");
      else
        expect(error.message).toContain(
          "git worktree prune acts on the whole repository",
        );
      expect(f.flags.branch).toBe(true);
      expect(f.files.get("forge-lanes.json")).toContain('"/lane"');
    } finally {
      await f.dispose();
    }
  }
}, 30000);

test("a lane branch another worktree has checked out is kept with the registry row and journal", async () => {
  const f = await fixture();
  try {
    f.flags.holder = true;
    const error = await refusal(() => f.close());
    expect(error.code).toBe("INPUT_CONFLICT");
    expect(error.message).toContain("[worktree path]");
    expect(error.message).not.toContain("/elsewhere");
    expect(error.message).toContain(
      "branch, registry row and journal were kept",
    );
    expect(error.observed?.next).toEqual([resume]);
    expect(f.flags.branch).toBe(true);
    expect(
      f.flags.calls.some(
        (args) => args[0] === "update-ref" && args[2] === "refs/heads/feature",
      ),
    ).toBe(false);
    expect(f.files.get("forge-lanes.json")).toContain('"/lane"');
    expect(
      [...f.files.keys()].some((path) => path.startsWith("forge-lane-close-")),
    ).toBe(true);
    f.flags.holder = false;
    expect(await f.close()).toMatchObject({ status: "closed", removed: true });
    expect(f.flags.branch).toBe(false);
  } finally {
    await f.dispose();
  }
}, 30000);

test("receipt refusal leaves lease expiry and renewal events unchanged", async () => {
  const f = await fixture();
  try {
    const lease = f.state.lease(`issue:${id}`);
    const events = f.owner.events(namespace);
    await expect(f.close({ receipt: "missing" })).rejects.toThrow(
      "RECEIPT_INVALID",
    );
    expect(f.state.lease(`issue:${id}`)).toEqual(lease);
    expect(
      f.owner
        .events(namespace)
        .filter((event) => event.type.startsWith("lease.")),
    ).toEqual(events.filter((event) => event.type.startsWith("lease.")));
    expect(f.flags.present).toBe(true);
  } finally {
    await f.dispose();
  }
});

test("landing comment recovery rejects mismatched authority and cannot mutate issue or claim", async () => {
  const f = await fixture();
  try {
    f.flags.failComment = true;
    await expect(f.close()).rejects.toThrow("injected landing comment failure");
    f.state.release(`issue:${id}`);
    const issue = f.state.get(`issue:${id}`),
      lease = f.state.lease(`issue:${id}`);
    const input = { id, pr: 1, receipt: "proof", generation: 1 };
    for (const mismatch of [
      { id: "work-2" },
      { pr: 2 },
      { receipt: "other" },
      { generation: 2 },
    ]) {
      expect(() =>
        f.state.appendLandingComment({ ...input, ...mismatch }),
      ).toThrow();
    }
    expect(f.comments()).toHaveLength(0);
    const written = f.state.appendLandingComment(input);
    const events = f.owner.events(namespace);
    expect(f.state.appendLandingComment(input)).toEqual(written);
    expect(f.owner.events(namespace)).toEqual(events);
    expect(f.comments()).toHaveLength(1);
    expect(f.state.get(`issue:${id}`)).toEqual(issue);
    expect(f.state.lease(`issue:${id}`)).toEqual(lease);
    expect(() =>
      f.state.put(`issue:${id}`, {}, { expectRevision: issue!.revision }),
    ).toThrow();
  } finally {
    await f.dispose();
  }
});

test("two no-PR drops with the same reason append two distinct landing notes", async () => {
  const f = await fixture();
  try {
    const input = {
      pr: undefined,
      receipt: undefined,
      noPr: true,
      dropped: "Replaced",
    };
    await f.close(input);
    f.flags.present = true;
    f.flags.branch = true;
    f.files.set("forge-lanes.json", JSON.stringify([f.lane]));
    await f.close(input);
    expect(f.comments()).toHaveLength(2);
    const bodies = f
      .comments()
      .map((row) => (row.value as { body: string }).body);
    expect(new Set(bodies).size).toBe(2);
    expect(
      [...f.files.keys()].filter((path) => path.includes("close-no-pr-")),
    ).toHaveLength(2);
  } finally {
    await f.dispose();
  }
});

test("lane.close bounds a retained-commit note and reports omitted commits", async () => {
  const f = await fixture();
  const limit = tracker.$defs.CommentInput.properties.body.maxLength;
  try {
    f.flags.localHead = "c".repeat(40);
    f.flags.retained = [
      `${"c".repeat(40)} short`,
      `${"d".repeat(40)} ${"x".repeat(limit)}`,
      `${"e".repeat(40)} later`,
    ].join("\n");
    await f.close({
      pr: undefined,
      receipt: undefined,
      noPr: true,
      dropped: "Fixture finished",
    });
    const [comment] = f.comments();
    expect(comment).toBeDefined();
    const body = (comment!.value as { body: string }).body;
    expect(Array.from(body).length).toBeLessThanOrEqual(limit);
    expect(body).toContain(`${"c".repeat(40)} short`);
    expect(body).toEndWith("[Note shortened; 2 retained commits omitted]");
    expect(validateWorkRecord(comment!.key, comment!.value)).toBeUndefined();
  } finally {
    await f.dispose();
  }
});

test("a lane that switched its checkout to a new branch closes with the PR from that branch", async () => {
  const f = await fixture(false);
  try {
    f.flags.checkout = "feature-b";
    f.flags.prBranch = "feature-b";
    const closed = (await f.close()) as { removed: boolean; status: string };
    expect(closed.removed).toBe(true);
    expect(closed.status).toBe("closed");
    expect(f.flags.present).toBe(false);
    expect(f.files.get("forge-lanes.json")).not.toContain(id);
    const links = f.owner
      .list(namespace, `link:${id}:`)
      .map((row) => row.value as { relation: string; url: string });
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ relation: "delivers", url });
    expect(
      (f.owner.get(namespace, `issue:${id}`)?.value as { status: string })
        .status,
    ).toBe("closed");
  } finally {
    await f.dispose();
  }
});

test("a switched lane still refuses a PR whose branch matches neither recorded nor checkout branch", async () => {
  const f = await fixture();
  try {
    f.flags.checkout = "feature-b";
    f.flags.prBranch = "feature-c";
    await expect(f.close()).rejects.toThrow("INPUT_CONFLICT");
    expect(f.flags.present).toBe(true);
  } finally {
    await f.dispose();
  }
});

test("a switched lane still refuses a checkout with unpushed commits", async () => {
  const f = await fixture();
  try {
    f.flags.checkout = "feature-b";
    f.flags.prBranch = "feature-b";
    f.flags.localHead = "c".repeat(40);
    f.flags.ancestor = false;
    await expect(f.close()).rejects.toThrow("INPUT_CONFLICT");
    expect(f.flags.present).toBe(true);
  } finally {
    await f.dispose();
  }
});

const snapshot = (f: Awaited<ReturnType<typeof fixture>>) =>
  JSON.stringify({
    files: [...f.files.entries()],
    present: f.flags.present,
    branch: f.flags.branch,
    issue: f.owner.get(namespace, `issue:${id}`),
    links: f.owner.list(namespace, `link:${id}:`),
    comments: f.comments(),
  });

type Fixture = Awaited<ReturnType<typeof fixture>>;
test("GitHub check IDs direct callers to the appropriate close command", async () => {
  const f = await fixture(false, hostedUrl);
  const receipt = `github-actions:check-run:18:${head}:success`;
  try {
    await expect(f.close({ receipt })).rejects.toMatchObject({
      message: "RECEIPT_INVALID",
      detail: expect.stringContaining("--hosted-evidence") as unknown,
    });
    await expect(
      operations["issue.close"]!({
        input: { id, receipt },
        services: f.services,
        signal: new AbortController().signal,
        deadline: Number.MAX_SAFE_INTEGER,
      }),
    ).rejects.toMatchObject({
      message: "RECEIPT_INVALID",
      detail: expect.stringContaining("forge issue close") as unknown,
    });
  } finally {
    await f.dispose();
  }
}, 30_000);

const hostedInput = { hostedEvidence: true, receipt: undefined };
test("lane close accepts exactly one evidence mode and requires a PR for hosted evidence", () => {
  const schemaId = "https://test.invalid/lane-close";
  const schema = new SchemaRegistry([{ ...laneCloseInput, $id: schemaId }]);
  const validate = (input: Record<string, unknown>) =>
    schema.validate(schemaId, { id, ...input }, true);
  for (const input of [
    { pr: 1, hostedEvidence: true },
    { pr: 1, receipt: "proof" },
    { pr: 1, dropped: "fixture" },
    { noPr: true, dropped: "fixture" },
  ])
    expect(validate(input)).toEqual([]);
  for (const input of [
    { hostedEvidence: true },
    { pr: 1, hostedEvidence: false },
    { pr: 1, hostedEvidence: true, receipt: "proof" },
    { pr: 1, hostedEvidence: true, dropped: "fixture" },
    { noPr: true, hostedEvidence: true, dropped: "fixture" },
  ])
    expect(validate(input).length).toBeGreaterThan(0);
}, 30_000);

const hostedUrl = "https://github.com/harshanandak/forge/pull/1";
const ciGate = (databaseId = 17, workflowId = 10) => ({
  __typename: "CheckRun",
  databaseId,
  name: "CI Gate",
  status: "COMPLETED",
  conclusion: "SUCCESS",
  isRequired: true,
  checkSuite: {
    app: { slug: "github-actions" },
    workflowRun: { workflow: { databaseId: workflowId } },
    commit: { oid: head },
    repository: { nameWithOwner: "harshanandak/forge" },
  },
});
function checkPage(
  nodes: unknown[],
  totalCount = nodes.length,
  oid = head,
  endCursor: string | null = null,
) {
  return {
    data: {
      repository: {
        object: {
          oid,
          statusCheckRollup: {
            contexts: {
              totalCount,
              pageInfo: { hasNextPage: endCursor !== null, endCursor },
              nodes,
            },
          },
        },
      },
    },
  };
}
const hostedRefusals: [string, string, (f: Fixture) => void][] = [
  [
    "stale lane head",
    "HOSTED_EVIDENCE_HEAD_MISMATCH",
    (f) => {
      f.flags.localHead = "c".repeat(40);
    },
  ],
  ...["OPEN", "CLOSED"].map((state): [string, string, (f: Fixture) => void] => [
    state,
    "HOSTED_EVIDENCE_NOT_MERGED",
    (f) => {
      f.flags.prState = state;
    },
  ]),
  ...(
    [
      ["missing CI Gate", checkPage([])],
      ["failed CI Gate", checkPage([{ ...ciGate(), conclusion: "FAILURE" }])],
      [
        "two CI Gate runs when one has no database ID",
        checkPage([ciGate(), { ...ciGate(18), databaseId: undefined }]),
      ],
      [
        "a CI Gate run without a workflow ID",
        checkPage([
          {
            ...ciGate(),
            checkSuite: { ...ciGate().checkSuite, workflowRun: null },
          },
        ]),
      ],
      [
        "a newer CI Gate success in a different workflow",
        checkPage([{ ...ciGate(), conclusion: "FAILURE" }, ciGate(18, 11)]),
      ],
      [
        "a second CI Gate still running",
        checkPage([
          ciGate(),
          { ...ciGate(18), status: "IN_PROGRESS", conclusion: null },
        ]),
      ],
      [
        "another app",
        checkPage([
          {
            ...ciGate(),
            checkSuite: { ...ciGate().checkSuite, app: { slug: "other-app" } },
          },
        ]),
      ],
      [
        "another repository",
        checkPage([
          {
            ...ciGate(),
            checkSuite: {
              ...ciGate().checkSuite,
              repository: { nameWithOwner: "fork/forge" },
            },
          },
        ]),
      ],
      [
        "another check suite head",
        checkPage([
          {
            ...ciGate(),
            checkSuite: { ...ciGate().checkSuite, commit: { oid: merge } },
          },
        ]),
      ],
      ["another queried head", checkPage([ciGate()], 1, merge)],
      [
        "a same-name status beside the real run",
        checkPage([
          ciGate(),
          {
            __typename: "StatusContext",
            context: "CI Gate",
            state: "SUCCESS",
            isRequired: true,
          },
        ]),
      ],
      ["an incomplete page", checkPage([ciGate()], 2)],
    ] as const
  ).map(([name, page]): [string, string, (f: Fixture) => void] => [
    name,
    "HOSTED_EVIDENCE_UNVERIFIED",
    (f) => {
      f.flags.checkPages = [page];
    },
  ]),
];

for (const [name, code, setup] of hostedRefusals) {
  test(`hosted lane close refuses ${name} with ${code} before changing the lane`, async () => {
    const f = await fixture(false, hostedUrl);
    try {
      f.flags.checkPages = [checkPage([ciGate()])];
      setup(f);
      const before = snapshot(f);
      const error = await refusal(() => f.close(hostedInput));
      expect(error.code).toBe(code);
      expect(snapshot(f)).toBe(before);
      expect(f.flags.calls.some((args) => args.includes("--ff-only"))).toBe(
        false,
      );
      if (code === "HOSTED_EVIDENCE_HEAD_MISMATCH") {
        expect(error.observed?.next).toEqual([
          ["git", "-C", "[lane path]", "fetch", "origin", "pull/1/head"],
          ["git", "-C", "[lane path]", "merge", "--ff-only", head],
          ["forge", "lane", "close", id, "--pr", "1", "--hosted-evidence"],
        ]);
      }
    } finally {
      await f.dispose();
    }
  }, 30_000);
}

for (const draftFailed of [false, true])
  test(`hosted lane close uses the successful CI Gate receipt (${draftFailed ? "after a failed draft" : "single run"})`, async () => {
    const f = await fixture(false, hostedUrl);
    try {
      const ready = checkPage([ciGate(18)], draftFailed ? 2 : 1);
      const draft = checkPage(
        [{ ...ciGate(), conclusion: "FAILURE" }],
        2,
        head,
        "ready",
      );
      f.flags.checkPages = draftFailed ? [draft, ready] : [ready];
      await expect(f.close(hostedInput)).resolves.toMatchObject({
        status: "closed",
        removed: true,
      });
      expect(f.state.get(`landing:${id}:1`)?.value).toMatchObject({
        receipt: `github-actions:check-run:18:${head}:success`,
      });
    } finally {
      await f.dispose();
    }
  }, 30_000);

test("hosted lane close accepts two successful runs and resumes from the saved evidence after a rerun", async () => {
  const f = await fixture(false, hostedUrl);
  const proof = `github-actions:check-run:18:${head}:success`;
  try {
    f.flags.checkPages = [checkPage([ciGate(), ciGate(18)])];
    f.flags.failComment = true;
    await expect(f.close(hostedInput)).rejects.toThrow(
      "injected landing comment failure",
    );
    expect(f.state.get(`issue:${id}`)?.value).toMatchObject({
      status: "closed",
      receipt: proof,
    });
    expect(f.state.get(`landing:${id}:1`)?.value).toMatchObject({
      receipt: proof,
    });
    f.flags.checkPages = [
      checkPage([{ ...ciGate(19), conclusion: "FAILURE" }]),
    ];
    f.flags.calls.length = 0;
    expect(await f.close(hostedInput)).toMatchObject({
      status: "closed",
      removed: true,
    });
    expect(f.flags.calls.some((args) => args[0] === "api")).toBe(false);
    const comment = f.comments()[0]?.value as { body: string } | undefined;
    expect(comment?.body).toContain(`Hosted CI evidence: ${proof}`);
    expect(f.files.get("forge-lanes.json")).not.toContain(id);
  } finally {
    await f.dispose();
  }
}, 30_000);

const refusals: [string, string, (f: Fixture) => void][] = [
  [
    "a PR merged into a branch other than main",
    "PR_NOT_MERGED",
    (f) => {
      f.flags.prBase = "release";
    },
  ],
  [
    "a merge commit with no common ancestor with fetched main",
    "PR_NOT_MERGED",
    (f) => {
      f.flags.mergeBase = "none";
    },
  ],
  [
    "a merge commit whose merge base with fetched main is another commit",
    "PR_NOT_MERGED",
    (f) => {
      f.flags.mergeBase = "other";
    },
  ],
  [
    "a merge commit that cannot be found on fetched main",
    "PR_NOT_MERGED",
    (f) => {
      f.flags.mergeBase = "empty";
    },
  ],
  [
    "a failed ancestry check in a shallow clone",
    "MERGE_UNVERIFIABLE",
    (f) => {
      f.flags.mergeBase = "none";
      f.flags.shallow = true;
    },
  ],
];

for (const [name, code, setup] of refusals) {
  test(`${name} is refused with ${code} and nothing is written or removed`, async () => {
    const f = await fixture();
    try {
      setup(f);
      const before = snapshot(f);
      await expect(f.close()).rejects.toThrow(code);
      expect(snapshot(f)).toBe(before);
      expect(f.flags.present).toBe(true);
      expect(f.flags.branch).toBe(true);
      expect(f.flags.privateRefs.size).toBe(0);
    } finally {
      await f.dispose();
    }
  }, 30_000);
}

test("a failed ancestry check outside a shallow clone is not reported as shallow", async () => {
  const f = await fixture();
  try {
    f.flags.mergeBase = "none";
    await expect(f.close()).rejects.toThrow("PR_NOT_MERGED");
    expect(f.flags.calls).toContainEqual([
      "rev-parse",
      "--is-shallow-repository",
    ]);
  } finally {
    await f.dispose();
  }
}, 30_000);

test("a PR merged into main with its merge commit on fetched main still closes", async () => {
  const f = await fixture();
  try {
    const closed = (await f.close()) as { removed: boolean; status: string };
    expect(closed).toMatchObject({ removed: true, status: "closed" });
    const fetch = f.flags.calls.find(
      (args) => args[0] === "fetch" && args[2]?.startsWith("+refs/heads/main:"),
    );
    expect(fetch).toBeDefined();
    const mainRef = fetch![2]!.split(":")[1]!;
    expect(mainRef).toMatch(/^refs\/forge\/lane-close\//);
    expect(f.flags.calls).toContainEqual(["merge-base", merge, mainRef]);
    expect(f.flags.privateRefs.size).toBe(0);
    const view = f.flags.calls.find((args) => args[0] === "pr");
    expect(view?.[view.indexOf("--json") + 1]?.split(",").sort()).toEqual(
      [
        "state",
        "headRefName",
        "baseRefName",
        "headRefOid",
        "mergeCommit",
        "url",
      ].sort(),
    );
  } finally {
    await f.dispose();
  }
}, 30_000);

test("the private fetch writes only its own ref", async () => {
  const f = await fixture();
  try {
    await f.close();
    const fetch = f.flags.calls.find((args) => args[0] === "fetch");
    expect(fetch?.slice(3)).toEqual([
      "--refmap=",
      "--no-tags",
      "--no-prune",
      "--no-recurse-submodules",
    ]);
  } finally {
    await f.dispose();
  }
}, 30_000);

/** The next close runs well after a call that was cancelled or timed out. */
async function closeLater(f: Awaited<ReturnType<typeof fixture>>) {
  f.flags.refuse = false;
  f.flags.afterFetch = undefined;
  f.time.value += 2 * 3600000;
  await f.close();
}

test("a signal aborted right after the fetch reports the original error and the next close removes the leftover ref", async () => {
  const f = await fixture();
  try {
    const controller = new AbortController();
    f.flags.afterFetch = () => {
      controller.abort();
      f.flags.refuse = true;
    };
    await expect(f.close({}, { signal: controller.signal })).rejects.toThrow(
      "SERVICE_EXPIRED: merge-base",
    );
    await closeLater(f);
    expect(f.flags.privateRefs.size).toBe(0);
  } finally {
    await f.dispose();
  }
}, 30_000);

test("a deadline that expires right after the fetch reports the original error and the next close removes the leftover ref", async () => {
  const f = await fixture(),
    deadline = f.time.value + 60_000;
  try {
    f.flags.afterFetch = () => {
      f.time.value = deadline + 1;
      f.flags.refuse = true;
    };
    await expect(f.close({}, { deadline })).rejects.toThrow(
      "INVOCATION_TIMEOUT",
    );
    await closeLater(f);
    expect(f.flags.privateRefs.size).toBe(0);
  } finally {
    await f.dispose();
  }
}, 30_000);

test("the next close removes a stale private ref and keeps a fresh one", async () => {
  const f = await fixture(),
    fresh = `refs/forge/lane-close/${f.time.value}-11111111-2222-4333-8444-555555555555`;
  try {
    f.flags.privateRefs.add(
      "refs/forge/lane-close/1-11111111-2222-4333-8444-555555555555",
    );
    f.flags.privateRefs.add(fresh);
    await f.close();
    expect([...f.flags.privateRefs]).toEqual([fresh]);
  } finally {
    await f.dispose();
  }
}, 30_000);

for (const mode of [
  "ordinary",
  "recovered after release",
  "recovered after expiry",
])
  test(`a landing note after a deleted high comment takes the next shared suffix (${mode})`, async () => {
    const f = await fixture();
    try {
      for (const n of [1, 2])
        f.owner.put(
          namespace,
          `comment:${id}:${n}`,
          { id, body: `earlier ${n}` },
          f.holder.actor,
          { expectRevision: 0 },
        );
      f.owner.delete(namespace, `comment:${id}:2`, f.holder.actor, {
        expectRevision: 1,
      });
      const deleted = f.owner.events(namespace, `comment:${id}:2`);
      const key = `comment:${id}:3`;
      if (mode === "ordinary") await f.close();
      else {
        f.flags.failComment = true;
        await expect(f.close()).rejects.toThrow(
          "injected landing comment failure",
        );
        if (mode.endsWith("release")) f.state.release(`issue:${id}`);
        else f.expire();
        const issue = f.state.get(`issue:${id}`),
          lease = f.state.lease(`issue:${id}`);
        const input = { id, pr: 1, receipt: "proof", generation: 1 };
        const written = f.state.appendLandingComment(input);
        expect(written.key).toBe(key);
        // The matching-note early return writes nothing and takes no number.
        const events = f.owner.events(namespace);
        expect(f.state.appendLandingComment(input)).toEqual(written);
        expect(f.owner.events(namespace)).toEqual(events);
        expect(f.state.get(`issue:${id}`)).toEqual(issue);
        expect(f.state.lease(`issue:${id}`)).toEqual(lease);
      }
      expect(f.comments().map((row) => row.key)).toEqual([
        `comment:${id}:1`,
        key,
      ]);
      expect(
        f.owner.get(namespace, `allocation:comment:${id}:`)?.value,
      ).toEqual({ prefix: `comment:${id}:`, number: 3 });
      expect(f.owner.events(namespace, `comment:${id}:2`)).toEqual(deleted);
    } finally {
      await f.dispose();
    }
  }, 30_000);

test("SSH alias closes against the resolved PR repository", async () => {
  const f = await fixture();
  try {
    f.flags.origin = "ssh://git@github-work/example/repo.git";
    f.flags.hostname = "github.com";
    expect(await f.close()).toMatchObject({ removed: true });
    expect(f.flags.calls).toContainEqual(["-G", "-l", "git", "github-work"]);
  } finally {
    await f.dispose();
  }
}, 30000);

for (const host of ["github.com", "github-work"])
  test(`SSH over port 443 closes against github.com for ${host}`, async () => {
    const f = await fixture();
    try {
      f.flags.origin = `git@${host}:example/repo.git`;
      f.flags.hostname = "ssh.github.com";
      expect(await f.close()).toMatchObject({ removed: true });
    } finally {
      await f.dispose();
    }
  }, 30000);

test("a custom Git SSH command keeps the remote's own host", async () => {
  const f = await fixture();
  try {
    f.flags.origin = "git@github.com:example/repo.git";
    f.flags.sshCommand = "ssh -F other-config";
    f.flags.hostname = "other.example";
    expect(await f.close()).toMatchObject({ removed: true });
    expect(f.flags.calls.some((args) => args[0] === "-G")).toBe(false);
  } finally {
    await f.dispose();
  }
}, 30000);

test("SSH alias pointing elsewhere refuses cleanup", async () => {
  const f = await fixture();
  try {
    f.flags.origin = "git@github-work:example/repo.git";
    f.flags.hostname = "other.example";
    expect((await refusal(() => f.close())).message).toContain(
      "other.example/example/repo",
    );
    expect(f.flags.present).toBe(true);
  } finally {
    await f.dispose();
  }
}, 30000);

test("pending close accepts explicit discard after ignored files block cleanup", async () => {
  const f = await fixture();
  try {
    f.flags.failCleanup = true;
    await expect(f.close()).rejects.toThrow("INPUT_CONFLICT");
    f.flags.ignored = "!! keep.env\0";
    const blocked = await refusal(() => f.close());
    expect(blocked.observed?.next).toContainEqual([
      ...resume,
      "--discard-ignored",
    ]);
    expect(
      (await refusal(() => f.close({ discardIgnored: true, keepOpen: true })))
        .message,
    ).toContain("Resume the pending close arguments");
    await expect(f.close({ discardIgnored: true })).rejects.toThrow(
      "INPUT_CONFLICT",
    );
    expect(f.files.get(`forge-lane-close-${id}.json`)).toContain(
      '"discardIgnored":true',
    );
    expect((await refusal(() => f.close())).message).toContain(
      "Resume the pending close arguments",
    );
    f.flags.failCleanup = false;
    expect(await f.close({ discardIgnored: true })).toMatchObject({
      removed: true,
    });
    expect(f.comments()).toHaveLength(1);
  } finally {
    await f.dispose();
  }
}, 30000);

for (const moment of [2, 3, 4, 5]) {
  for (const change of ["index", "file", "ignored", "raw bytes"]) {
    test(
      "set aside preserves a changed " + change + " at snapshot " + moment,
      async () => {
        const f = await fixture();
        try {
          const run = f.services.process.run;
          Object.assign(f.services.files, { safeLanePath: () => true });
          let snapshot = 0;
          f.services.process.run = async (exe, args, options) => {
            const reply = await run(exe, args, options);
            if (args.includes("--modified")) snapshot++;
            if (change === "raw bytes") {
              if (args.includes("--modified")) reply.stdout = "? draft\0";
              if (args.includes("--stage") && options?.env?.GIT_INDEX_FILE)
                reply.stdout = "100644 " + head + " 0\tdraft\0";
              if (args[0] === "hash-object" && args.includes("-w"))
                reply.stdout = snapshot === moment ? merge : head;
            }
            if (
              change === "ignored" &&
              args[0] === "ls-files" &&
              args.includes("--ignored")
            )
              reply.stdout = "dist/old\0";
            if (snapshot === moment && args[0] === "ls-files") {
              if (change === "ignored" && args.includes("--ignored"))
                reply.stdout = "dist/new\0";
              if (
                args.includes("--stage") &&
                ((change === "index" && !options?.env?.GIT_INDEX_FILE) ||
                  (change === "file" && options?.env?.GIT_INDEX_FILE))
              )
                reply.stdout =
                  (args.includes("-v") ? "H " : "") +
                  "100644 " +
                  merge +
                  " 0\tdraft\0";
            }
            return reply;
          };
          expect((await refusal(() => f.close({ setAside: true }))).code).toBe(
            "INPUT_CONFLICT",
          );
          expect(snapshot).toBe(moment);
          expect(f.flags.calls.some((a) => a[1] === "remove")).toBe(false);
        } finally {
          await f.dispose();
        }
      },
      30000,
    );
  }
}
for (const moment of [1, 2, 3]) {
  test(
    "set aside checks HEAD at checkout check " + moment,
    async () => {
      const f = await fixture();
      try {
        const run = f.services.process.run;
        let checks = 0;
        f.services.process.run = async (exe, args, options) => {
          const reply = await run(exe, args, options);
          if (args.includes("--git-path") && ++checks === moment)
            reply.stdout = merge + "\n/repo/.git/worktrees/lane/modules";
          return reply;
        };
        expect((await refusal(() => f.close({ setAside: true }))).code).toBe(
          "INPUT_CONFLICT",
        );
        expect(f.flags.calls.some((a) => a[1] === "remove")).toBe(false);
      } finally {
        await f.dispose();
      }
    },
    30000,
  );
}
