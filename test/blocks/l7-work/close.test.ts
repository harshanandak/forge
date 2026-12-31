import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { inlineWorkPrimitives } from "../../../tools/bundle-work-primitives.ts";
import { captureBlock, Catalog } from "../../../src/core/catalog/index.ts";
import { Runtime } from "../../../src/core/runtime/index.ts";
import { TrustStore, admit, grant } from "../../fixtures/owner-approval.ts";
import { nodeRunIsolation } from "../../../src/adapters/node-runtime/isolation.ts";
import type { ProcessService } from "../../../src/assembly/providers.ts";
import type { ProcessResult } from "../../../src/ports/process.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { refuse } from "../../../src/core/trust/index.ts";
import { fakeNext } from "./fake-numbered.ts";
import { formatComment } from "../../../src/blocks/work/comment.ts";

setDefaultTimeout(30_000);

type Handler = (call: {
  input: Record<string, unknown>;
  services: unknown;
}) => Record<string, unknown> | Promise<Record<string, unknown>>;
let operations: Record<string, Handler>;
const globals = globalThis as Record<string, unknown>;
const previousFail = globals.fail;
beforeAll(() => {
  globals.fail = (code: string) => {
    throw new Error(code);
  };
  operations = require(
    resolve(import.meta.dirname, "../../../src/blocks/work/entry.cts"),
  ) as typeof operations;
});
afterAll(() => {
  if (previousFail === undefined) delete globals.fail;
  else globals.fail = previousFail;
});

const head = "a".repeat(40);
const merge = "b".repeat(40);
const pr = "https://github.com/example/repo/pull/1";
const merged = {
  state: "MERGED",
  headRefOid: head,
  mergeCommit: { oid: merge },
};

function laneCloseFixture(interrupt: "comment" | "close") {
  type Row = {
    key: string;
    value: Record<string, unknown>;
    revision: number;
    updatedAt: string;
  };
  const rows = new Map<string, Row>();
  const put = (key: string, value: Record<string, unknown>) => {
    const row = {
      key,
      value,
      revision: (rows.get(key)?.revision ?? 0) + 1,
      updatedAt: "2026-11-05T00:00:00Z",
    };
    rows.set(key, row);
    return row;
  };
  put("issue:work-1", {
    id: "work-1",
    title: "Deliver",
    status: "open",
    dependsOn: [],
  });
  put("link:work-1:1", { relation: "delivers", url: pr });
  const lane = { issue: "work-1", branch: "b", worktree: "/w", brief: "" };
  const files = new Map([["forge-lanes.json", JSON.stringify([lane])]]);
  const flags = {
    failComment: interrupt === "comment",
    failClose: interrupt === "close",
    present: true,
    branch: true,
  };
  const blockerRef: {
    current: { id: string; status: string; subject: string } | undefined;
  } = { current: undefined };
  const services = {
    state: {
      formatComment,
      acquire() {},
      putMany() {},
      lease: () => ({ generation: 1 }),
      now: () => 0,
      get: (key: string) => rows.get(key),
      list: (prefix: string) =>
        [...rows.values()].filter((row) => row.key.startsWith(prefix)),
      count: (prefix: string) =>
        [...rows.keys()].filter((key) => key.startsWith(prefix)).length,
      appendLandingComment: (input: { id: string; pr: number }) => {
        const note = rows.get(`landing:${input.id}:${input.pr}`)!.value.note;
        const prefix = `comment:${input.id}:`;
        const comments = [...rows.values()].filter((row) =>
          row.key.startsWith(prefix),
        );
        return (
          comments.find((row) => row.value.body === note) ??
          put(prefix + (comments.length + 1), { id: input.id, body: note })
        );
      },
      put: (key: string, value: Record<string, unknown>) => {
        if (
          key === "issue:work-1" &&
          value.status === "closed" &&
          flags.failClose
        ) {
          flags.failClose = false;
          throw new Error("injected close failure");
        }
        return put(key, value);
      },
      // The landing note is a numbered write, so the injected failure fires at the numbered-write seam.
      putNext: (prefix: string, build: Parameters<typeof fakeNext>[2]) => {
        if (prefix.startsWith("comment:") && flags.failComment) {
          flags.failComment = false;
          throw new Error("injected comment failure");
        }
        return fakeNext(
          {
            maxNumber: (p: string) =>
              [...rows.keys()]
                .filter((key) => key.startsWith(p))
                .reduce(
                  (max, key) =>
                    Math.max(max, Number(/\d+$/.exec(key)?.[0] ?? 0)),
                  0,
                ),
            put: (key: string, value: unknown) =>
              put(key, value as Record<string, unknown>),
          },
          prefix,
          build,
        );
      },
    },
    receipts: {
      get: () => ({ id: "proof", status: "PASS", subject: merge }),
      supersededBy: () => blockerRef.current,
    },
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000001" },
    files: {
      root: "/project",
      read: (path: string) => files.get(path),
      write: files.set.bind(files),
      remove: files.delete.bind(files),
      inspect() {},
      lane: () => (flags.present ? "worktree" : "missing"),
      list: () => [...files.keys()],
      lock: () => ({ release() {} }),
    },
    environment: { select: () => ({}) },
    process: {
      cwd: "/project",
      resolve: (path: string) => ({ kind: "resolved", path }),
      run: (_executable: unknown, args: string[]) => {
        let stdout = "",
          exitCode = 0;
        if (args[0] === "pr")
          stdout = JSON.stringify({
            ...merged,
            headRefName: lane.branch,
            baseRefName: "main",
            url: pr,
          });
        else if (args[1] === "cat-file")
          stdout = `tree ${"c".repeat(40)}\nparent ${"d".repeat(40)}\nparent ${head}\n\nFixture merge\n`;
        else if (args[0] === "worktree" && args[1] === "list")
          stdout = "worktree /project\0branch refs/heads/main\0\0";
        else if (args[0] === "for-each-ref")
          stdout = !flags.branch
            ? ""
            : `refs/heads/${lane.branch}` +
              (args[1]?.includes("%(objectname)") ? " " + head : "");
        else if (args.includes("--symbolic-full-name"))
          stdout = `${head}\nrefs/heads/${lane.branch}`;
        else if (args[0] === "rev-parse") stdout = head;
        else if (args.includes("refs/remotes/origin/HEAD"))
          stdout = "refs/remotes/origin/main";
        else if (args[0] === "merge-base") stdout = args[1]!;
        else if (args[0] === "symbolic-ref") stdout = lane.branch;
        else if (args[0] === "-C") {
          stdout = "true\n\n";
          if (!flags.present) exitCode = 1;
        } else if (args[0] === "worktree") flags.present = false;
        else if (args[0] === "update-ref") {
          if (!args[2]?.startsWith("refs/forge/lane-close/"))
            flags.branch = false;
        }
        return Promise.resolve({
          stdout,
          exitCode,
          stderr: "",
          timedOut: false,
          truncated: false,
          outputEvidence: {
            stdout: { complete: true },
            stderr: { complete: true },
          },
        });
      },
    },
  };
  const call = {
    input: { id: "work-1", pr: 1, receipt: "proof" },
    services,
    signal: new AbortController().signal,
    deadline: Number.MAX_SAFE_INTEGER,
  };
  return { rows, files, flags, blockerRef, services, call };
}

test("lane close retries an injected landing-comment write failure exactly once", async () => {
  const { rows, flags, blockerRef, services, call } =
    laneCloseFixture("comment");
  await expect(operations["lane.close"]!(call)).rejects.toThrow(
    "injected comment failure",
  );
  expect(rows.get("issue:work-1")?.value.status).toBe("closed");
  expect(services.state.count("comment:")).toBe(0);
  blockerRef.current = {
    id: "newer-fail-receipt",
    status: "FAIL",
    subject: merge,
  };
  await operations["lane.close"]!(call);
  expect(services.state.count("comment:")).toBe(1);
  expect(flags.present).toBe(false);
  expect(flags.branch).toBe(false);
});
test("lane close interrupted before issue close refuses a newer FAIL then succeeds after a newer PASS", async () => {
  const { rows, files, flags, blockerRef, call } = laneCloseFixture("close");
  await expect(operations["lane.close"]!(call)).rejects.toThrow(
    "injected close failure",
  );
  expect(rows.get("issue:work-1")?.value.status).toBe("open");
  expect([...files.keys()].some((name) => name !== "forge-lanes.json")).toBe(
    true,
  );
  blockerRef.current = {
    id: "newer-fail-receipt",
    status: "FAIL",
    subject: merge,
  };
  const previous = globals.fail;
  globals.fail = refuse;
  try {
    await operations["lane.close"]!(call);
    throw new Error("Expected superseded lane close resume to refuse");
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    expect((error as ForgeFailure).error).toMatchObject({
      code: "RECEIPT_SUPERSEDED",
    });
  } finally {
    globals.fail = previous;
  }
  expect(rows.get("issue:work-1")?.value.status).toBe("open");
  blockerRef.current = undefined;
  await operations["lane.close"]!(call);
  expect(rows.get("issue:work-1")?.value.status).toBe("closed");
  expect(flags.present).toBe(false);
  expect(flags.branch).toBe(false);
});
type ReceiptBlocker = { id: string; status: string; subject: string };
type Options = {
  links?: readonly { relation: string; url: string }[];
  pr?: unknown;
  process?: "missing" | "unbound" | "throw";
  environment?: "unbound";
  result?: Partial<ProcessResult>;
  blocker?: ReceiptBlocker;
  blockerDuringPr?: ReceiptBlocker;
};
function project(
  receipt?: { id: string; status: string; subject?: string },
  options: Options = {},
) {
  const calls: unknown[] = [];
  const links = (options.links ?? [{ relation: "delivers", url: pr }]).map(
    (value, i) => ({
      key: `link:work-1:${i + 1}`,
      revision: 1,
      value,
    }),
  );
  const process: ProcessService = {
    capability: "forge.process/v1",
    cwd: "/project",
    resolve(executable, env) {
      calls.push({ executable, env });
      return options.process === "missing"
        ? { kind: "unavailable", reason: "missing", remedy: "install gh" }
        : { kind: "resolved", path: "/fake/gh" };
    },
    run(executable, args, spawn) {
      calls.push({ executable, args, spawn });
      if (options.process === "throw")
        return Promise.reject(new Error("network failure"));
      const result = {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify(options.pr ?? merged),
        stderr: "",
        timedOut: false,
        truncated: false,
        durationMs: 0,
        ...options.result,
      };
      const blocker = options.blockerDuringPr;
      if (blocker)
        return Promise.resolve().then(() => {
          options.blocker = blocker;
          return result;
        });
      return Promise.resolve(result);
    },
  };
  let record = {
    key: "issue:work-1",
    revision: 1,
    updatedAt: "2026-10-26T00:00:00Z",
    value: {
      id: "work-1",
      title: "Deliver",
      status: "open",
      labels: [],
      dependsOn: [],
      createdAt: "2026-10-26T00:00:00Z",
    },
  };
  const state = {
    count: (prefix: string) =>
      [record, ...links].filter((row) => row.key.startsWith(prefix)).length,
    maxNumber: (prefix: string) =>
      [record, ...links]
        .filter((row) => row.key.startsWith(prefix))
        .reduce(
          (max, row) => Math.max(max, Number(/\d+$/.exec(row.key)?.[0] ?? 0)),
          0,
        ),
    now: () => 0,
    lease: () => undefined,
    acquire: () => undefined,
    get: (key: string) =>
      key === record.key ? structuredClone(record) : undefined,
    list: (prefix: string) =>
      structuredClone(
        [record, ...links].filter((row) => row.key.startsWith(prefix)),
      ),
    put(
      key: string,
      value: typeof record.value,
      options: { expectRevision: number },
    ) {
      expect(options.expectRevision).toBe(record.revision);
      record = {
        key,
        value: structuredClone(value),
        revision: record.revision + 1,
        updatedAt: record.updatedAt,
      };
      return structuredClone(record);
    },
  };
  return {
    state,
    calls,
    call: async (input: Record<string, unknown>) =>
      await operations["issue.close"]!({
        input: { id: "work-1", ...input },
        services: {
          state,
          ...(options.process === "unbound" ? {} : { process }),
          ...(options.environment === "unbound"
            ? {}
            : {
                environment: {
                  select: (names: readonly string[]) =>
                    Object.fromEntries(names.map((name) => [name, name])),
                },
              }),
          receipts: {
            get: (id: string) => {
              return receipt?.id === id ? receipt : undefined;
            },
            supersededBy: () => options.blocker,
          },
        },
      }),
    read: () =>
      operations["issue.show"]!({
        input: { id: "work-1" },
        services: { state },
      }) as Record<string, unknown>,
    stored: () => structuredClone(record),
  };
}

for (const input of [
  {},
  { reason: "merged in abc" },
  { withoutReceipt: "  \n\t" },
]) {
  test(`close refuses missing delivery evidence ${JSON.stringify(input)} without changing the item`, async () => {
    const harness = project();
    const before = harness.stored();
    await expect(harness.call(input)).rejects.toThrow("RECEIPT_REQUIRED");
    expect(harness.stored()).toEqual(before);
    expect(harness.read().status).toBe("open");
  });
}

for (const status of ["FAIL", "INCOMPLETE", "NOT_EXECUTED", undefined]) {
  test(`close refuses ${status ?? "unknown"} evidence without changing the item`, async () => {
    const harness = project(status ? { id: "receipt", status } : undefined);
    const before = harness.stored();
    await expect(harness.call({ receipt: "receipt" })).rejects.toThrow(
      "RECEIPT_INVALID",
    );
    expect(harness.stored()).toEqual(before);
  });
}

test("close stores its evidence, survives show readback and replaces previous evidence", async () => {
  const harness = project({ id: "receipt", status: "PASS", subject: head });
  expect(
    await harness.call({ receipt: "receipt", reason: "merged" }),
  ).toMatchObject({
    status: "closed",
    receipt: "receipt",
  });
  expect(harness.read()).toMatchObject({
    status: "closed",
    receipt: "receipt",
  });
  expect(await harness.call({ withoutReceipt: "Superseded" })).toMatchObject({
    status: "closed",
    withoutReceipt: "Superseded",
  });
  expect(harness.read().receipt).toBeUndefined();
  expect(harness.read()).toMatchObject({
    withoutReceipt: "Superseded",
  });
  await harness.call({ receipt: "receipt" });
  expect(harness.read().withoutReceipt).toBeUndefined();
  expect(harness.read().receipt).toBe("receipt");
});

test("an invalid supplied receipt cannot be hidden by an exemption", async () => {
  const harness = project();
  await expect(
    harness.call({ receipt: "unknown", withoutReceipt: "Superseded" }),
  ).rejects.toThrow("RECEIPT_INVALID");
  expect(harness.read().status).toBe("open");
});

for (const subject of [head, merge]) {
  test(`close binds a PASS receipt to delivered commit ${subject}`, async () => {
    const harness = project({ id: "receipt", status: "PASS", subject });
    expect(await harness.call({ receipt: "receipt" })).toMatchObject({
      status: "closed",
    });
    expect(harness.calls).toHaveLength(2);
    expect(harness.calls[1]).toMatchObject({
      args: ["pr", "view", pr, "--json", "state,headRefOid,mergeCommit"],
    });
  });
}

test("close refuses a PASS receipt superseded by a newer FAIL and stays open", async () => {
  const harness = project(
    { id: "receipt", status: "PASS", subject: head },
    {
      blocker: {
        id: "newer-fail-receipt",
        status: "FAIL",
        subject: head,
      },
    },
  );
  const before = harness.stored(),
    previous = globals.fail;
  globals.fail = refuse;
  try {
    await harness.call({ receipt: "receipt" });
    throw new Error("Expected superseded close to refuse");
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    expect((error as ForgeFailure).error).toMatchObject({
      code: "RECEIPT_SUPERSEDED",
    });
    expect((error as ForgeFailure).error.message).toContain(
      "newer-fail-receipt",
    );
  } finally {
    globals.fail = previous;
  }
  expect(harness.stored()).toEqual(before);
  expect(harness.read().status).toBe("open");
}, 10000);

test("close refuses a receipt superseded while the delivered PR lookup is in flight", async () => {
  const harness = project(
    { id: "receipt", status: "PASS", subject: head },
    {
      blockerDuringPr: {
        id: "newer-fail-receipt",
        status: "FAIL",
        subject: head,
      },
    },
  );
  const before = harness.stored(),
    previous = globals.fail;
  globals.fail = refuse;
  try {
    await harness.call({ receipt: "receipt" });
    throw new Error("Expected late superseded close to refuse");
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    expect((error as ForgeFailure).error).toMatchObject({
      code: "RECEIPT_SUPERSEDED",
    });
  } finally {
    globals.fail = previous;
  }
  expect(harness.calls[1]).toMatchObject({
    args: ["pr", "view", pr, "--json", "state,headRefOid,mergeCommit"],
  });
  expect(harness.stored()).toEqual(before);
  expect(harness.read().status).toBe("open");
}, 10000);

test("an issue already closed with a receipt can be closed again when superseded", async () => {
  const options: Options = {};
  const harness = project(
    { id: "receipt", status: "PASS", subject: head },
    options,
  );
  expect(await harness.call({ receipt: "receipt" })).toMatchObject({
    status: "closed",
    receipt: "receipt",
  });
  options.blocker = {
    id: "newer-fail-receipt",
    status: "FAIL",
    subject: head,
  };
  expect(await harness.call({ receipt: "receipt" })).toMatchObject({
    status: "closed",
    receipt: "receipt",
  });
}, 10000);

async function closeFailure(options: Options) {
  const harness = project(
    { id: "receipt", status: "PASS", subject: head },
    options,
  );
  const before = harness.stored(),
    previous = globals.fail;
  globals.fail = refuse;
  try {
    await harness.call({ receipt: "receipt" });
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    expect(harness.stored()).toEqual(before);
    return { error: (error as ForgeFailure).error, calls: harness.calls };
  } finally {
    globals.fail = previous;
  }
  throw new Error("Expected close to refuse before writing");
}

function expectClosePaths(error: { message: string; repair?: string }) {
  const guidance = `${error.message} ${error.repair ?? ""}`;
  expect(guidance).toContain(
    "forge issue link work-1 --relation delivers --url",
  );
  expect(guidance).toMatch(/merged/i);
  expect(guidance).toContain('--without-receipt "<reason>"');
}

test("unlinked receipt close names both working paths without writing or calling gh", async () => {
  const { error, calls } = await closeFailure({ links: [] });
  expect(error.code).toBe("PR_UNLINKED");
  expectClosePaths(error);
  expect(calls).toHaveLength(0);
}, 10000);

// gh's existing diagnostic: https://github.com/cli/cli/issues/14038
const missingPr =
  "GraphQL: Could not resolve to a PullRequest with the number of 1. (repository.pullRequest)";

test("missing delivered PR names its URL and both working paths with retry never and no write", async () => {
  const { error } = await closeFailure({
    result: { exitCode: 1, stderr: missingPr },
  });
  expect(error).toMatchObject({ code: "PR_NOT_FOUND", retry: "never" });
  expect(`${error.message} ${error.repair ?? ""}`).toContain(pr);
  expectClosePaths(error);
}, 10000);

const transientResults: readonly [string, Partial<ProcessResult>][] = [
  ["timeout", { exitCode: 1, timedOut: true, stderr: missingPr }],
  ["truncation", { exitCode: 1, truncated: true, stderr: missingPr }],
  ["network", { exitCode: 1, stderr: "error connecting to api.github.com" }],
  [
    "auth",
    {
      exitCode: 4,
      stderr: "To get started with GitHub CLI, please run: gh auth login",
    },
  ],
  [
    "repository lookup",
    {
      exitCode: 1,
      stderr:
        "GraphQL: Could not resolve to a Repository with the name 'example/repo'.",
    },
  ],
  ["ambiguous 404", { exitCode: 1, stderr: "HTTP 404: Not Found" }],
];
for (const [name, result] of transientResults) {
  test(`close keeps the current unavailable retry for ${name} without writing`, async () => {
    const { error } = await closeFailure({ result });
    expect(error).toMatchObject({
      code: "UNAVAILABLE",
      retry: "never",
      message: "Could not read the delivered PR; retry",
    });
  }, 10000);
}

test("a local project closes without a receipt, link or gh and stores its reason", async () => {
  const harness = project(undefined, { links: [], process: "unbound" });
  expect(await harness.call({ withoutReceipt: "local project" })).toMatchObject(
    {
      status: "closed",
      withoutReceipt: "local project",
    },
  );
  expect(harness.read()).toMatchObject({
    status: "closed",
    withoutReceipt: "local project",
  });
  expect(harness.calls).toHaveLength(0);
}, 10000);

const refusals: readonly [string, Options, string, string?][] = [
  ["old head", {}, "RECEIPT_HEAD_MISMATCH", "c".repeat(40)],
  ["unrelated receipt", {}, "RECEIPT_HEAD_MISMATCH", "d".repeat(40)],
  ["missing subject", {}, "RECEIPT_HEAD_MISMATCH"],
  ["no link", { links: [] }, "PR_UNLINKED"],
  [
    "non-PR link",
    {
      links: [
        {
          relation: "delivers",
          url: "https://github.com/example/repo/issues/1",
        },
      ],
    },
    "PR_UNLINKED",
  ],
  [
    "unrelated relation",
    { links: [{ relation: "references", url: pr }] },
    "PR_UNLINKED",
  ],
  [
    "open PR",
    { pr: { ...merged, state: "OPEN", mergeCommit: null } },
    "PR_NOT_MERGED",
  ],
  [
    "closed unmerged PR",
    { pr: { ...merged, state: "CLOSED", mergeCommit: null } },
    "PR_NOT_MERGED",
  ],
  [
    "newest open link",
    {
      links: [
        { relation: "delivers", url: pr },
        { relation: "delivers", url: `${pr}2` },
      ],
      pr: { ...merged, state: "OPEN", mergeCommit: null },
    },
    "PR_NOT_MERGED",
  ],
  ["missing gh", { process: "missing" }, "UNAVAILABLE"],
  ["unbound process", { process: "unbound" }, "UNAVAILABLE"],
  ["failed gh", { result: { exitCode: 1 } }, "UNAVAILABLE"],
  ["timed out gh", { result: { timedOut: true } }, "UNAVAILABLE"],
  ["thrown gh", { process: "throw" }, "UNAVAILABLE"],
  ["bad JSON", { result: { stdout: "{" } }, "UNAVAILABLE"],
  ["bad PR output", { pr: {} }, "UNAVAILABLE"],
  [
    "wrong field types",
    { pr: { ...merged, state: ["MERGED"] } },
    "UNAVAILABLE",
  ],
  ["empty head", { pr: { ...merged, headRefOid: "" } }, "UNAVAILABLE"],
  [
    "empty merge commit",
    { pr: { ...merged, mergeCommit: { oid: "" } } },
    "UNAVAILABLE",
  ],
  [
    "missing merge commit",
    { pr: { ...merged, mergeCommit: null } },
    "UNAVAILABLE",
  ],
  ["unbound environment", { environment: "unbound" }, "UNAVAILABLE"],
  ["truncated gh", { result: { truncated: true } }, "UNAVAILABLE"],
];
for (const [name, options, code, subject = head] of refusals) {
  test(`close refuses ${name} before any write`, async () => {
    const harness = project(
      {
        id: "receipt",
        status: "PASS",
        ...(name === "missing subject" ? {} : { subject }),
      },
      options,
    );
    const before = harness.stored();
    await expect(harness.call({ receipt: "receipt" })).rejects.toThrow(code);
    expect(harness.stored()).toEqual(before);
    if (code === "PR_UNLINKED") expect(harness.calls).toHaveLength(0);
    if (name === "newest open link")
      expect(harness.calls[1]).toMatchObject({
        args: [
          "pr",
          "view",
          `${pr}2`,
          "--json",
          "state,headRefOid,mergeCommit",
        ],
      });
  });
}

test("an exemption cannot hide a mismatched supplied receipt", async () => {
  const harness = project({
    id: "receipt",
    status: "PASS",
    subject: "c".repeat(40),
  });
  const before = harness.stored();
  await expect(
    harness.call({ receipt: "receipt", withoutReceipt: "Superseded" }),
  ).rejects.toThrow("RECEIPT_HEAD_MISMATCH");
  expect(harness.stored()).toEqual(before);
});

test("an exemption needs neither a delivery link nor a process slot", async () => {
  const harness = project(undefined, {
    links: [],
    process: "unbound",
    environment: "unbound",
  });
  expect(await harness.call({ withoutReceipt: "Superseded" })).toMatchObject({
    status: "closed",
  });
  expect(harness.calls).toHaveLength(0);
});

test("newest delivers link follows numeric append order beyond nine", async () => {
  const links = Array.from({ length: 12 }, (_, i) => ({
    relation: "delivers",
    url: `https://github.com/example/repo/pull/${i + 1}`,
  }));
  const harness = project(
    { id: "receipt", status: "PASS", subject: head },
    { links },
  );
  expect(await harness.call({ receipt: "receipt" })).toMatchObject({
    status: "closed",
  });
  expect(harness.calls[1]).toMatchObject({
    args: [
      "pr",
      "view",
      links[11]!.url,
      "--json",
      "state,headRefOid,mergeCommit",
    ],
  });
});

const capturedWork = await inlineWorkPrimitives(
  new Bun.Transpiler({ loader: "ts" }).transformSync(
    readFileSync(
      resolve(import.meta.dirname, "../../../src/blocks/work/entry.cts"),
      "utf8",
    ),
  ),
  resolve(import.meta.dirname, "../../../src/blocks/work/record-primitives.ts"),
);
function stateOnlyRuntime() {
  const root = resolve(import.meta.dirname, "../../../src/blocks/work");
  const block = captureBlock("work", {
    open: () => ({
      ownership: "borrowed",
      value: {
        read(name) {
          if (name === "entry.cjs")
            return new TextEncoder().encode(capturedWork);
          return readFileSync(
            resolve(root, name === "block.json" ? "forge.block.json" : name),
          );
        },
      },
    }),
  });
  const catalog = new Catalog(
    {
      schemaVersion: "forge.config/1",
      blocks: { work: { source: { path: "./work" }, bind: { state: "core" } } },
    },
    new Map([["work", block]]),
    undefined,
    ["forge.state@1.0.0"],
  );
  expect(catalog.list()).toContain("issue.close");
  expect(catalog.bindings("work").map((binding) => binding.slot)).toEqual([
    "state",
  ]);
  const harness = project();
  const trust = new TrustStore();
  admit(trust, block.digest);
  grant(trust, block.digest, [
    "issue:write",
    "external:process",
    "external:network",
    "environment:read",
  ]);
  const runtime = new Runtime(catalog, trust, {
    isolation: nodeRunIsolation,
    services: () =>
      Promise.resolve({
        ownership: "borrowed",
        value: { state: harness.state },
      }),
  });
  return {
    harness,
    close: (input: Record<string, unknown>) =>
      runtime.invoke({
        schemaVersion: "forge.invocation/1",
        requestId: "state-only-close",
        op: "issue.close",
        caller: "agent",
        input: { id: "work-1", ...input },
        context: {
          actor: { kind: "agent", id: "test" },
          session: { id: "test" },
          project: { id: "test", root: "/test" },
          leaseGeneration: 1,
        },
      }),
  };
}

for (const input of [{}, { reason: "merged" }]) {
  test(`state-only work composes and refuses missing evidence ${JSON.stringify(input)}`, async () => {
    const { harness, close } = stateOnlyRuntime();
    const before = harness.stored();
    expect(await close(input)).toMatchObject({
      ok: false,
      error: { code: "RECEIPT_REQUIRED" },
    });
    expect(harness.stored()).toEqual(before);
  });
}

for (const input of [
  { receipt: "receipt" },
  { receipt: "receipt", withoutReceipt: "Superseded" },
]) {
  test(`state-only work refuses unverifiable supplied receipt ${JSON.stringify(input)}`, async () => {
    const { harness, close } = stateOnlyRuntime();
    const before = harness.stored();
    expect(await close(input)).toMatchObject({
      ok: false,
      error: {
        code: "RECEIPTS_UNAVAILABLE",
        message:
          "Cannot verify receipt: the receipts slot is unbound; bind forge.receipts@1 or omit receipt and supply withoutReceipt",
      },
    });
    expect(harness.stored()).toEqual(before);
  });
}

test("state-only work closes with a stored explicit exemption", async () => {
  const { harness, close } = stateOnlyRuntime();
  expect(await close({ withoutReceipt: "Superseded" })).toMatchObject({
    ok: true,
    result: { status: "closed", withoutReceipt: "Superseded" },
  });
  expect(harness.read()).toMatchObject({
    status: "closed",
    withoutReceipt: "Superseded",
  });
  expect(harness.read().receipt).toBeUndefined();
});

test("lane.close passes GITHUB_TOKEN and GITHUB_ENTERPRISE_TOKEN and gh config folders and omits unset names", async () => {
  const ghNames = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GH_CONFIG_DIR",
    "XDG_CONFIG_HOME",
  ] as const;
  const cases: ReadonlyArray<{
    readonly source: Record<string, string>;
    readonly expected: Record<string, string>;
  }> = [
    {
      source: { PATH: "tools", GH_CONFIG_DIR: "gh", XDG_CONFIG_HOME: "xdg" },
      expected: { GH_CONFIG_DIR: "gh", XDG_CONFIG_HOME: "xdg" },
    },
    {
      source: { PATH: "tools", GITHUB_TOKEN: "placeholder-github-token" },
      expected: { GITHUB_TOKEN: "placeholder-github-token" },
    },
    {
      source: {
        PATH: "tools",
        GITHUB_ENTERPRISE_TOKEN: "placeholder-enterprise-token",
      },
      expected: { GITHUB_ENTERPRISE_TOKEN: "placeholder-enterprise-token" },
    },
    {
      source: { PATH: "tools" },
      expected: {},
    },
  ];
  for (const row of cases) {
    const lane = {
      id: "work-1",
      issue: "work-1",
      branch: "feat/one",
      worktree: "/project/.worktrees/one",
      base: "main",
      baseCommit: "d".repeat(40),
      brief: ".worktrees/briefs/work-1.md",
      status: "open",
    };
    const rows = new Map<string, { value: Record<string, unknown> }>([
      [
        "issue:work-1",
        {
          value: {
            id: "work-1",
            title: "Deliver",
            status: "open",
            dependsOn: [],
          },
        },
      ],
    ]);
    const files = new Map<string, string>([
      ["forge-lanes.json", JSON.stringify([lane])],
    ]);
    const seenEnvs: Array<Readonly<Record<string, string>>> = [];
    const services = {
      state: {
        get: (key: string) => rows.get(key),
        list: () => [],
        put: (key: string, value: Record<string, unknown>) =>
          rows.set(key, { value }),
        count: () => 0,
        lease: () => ({ generation: 1 }),
        acquire() {},
        putMany() {},
        now: () => 0,
      },
      receipts: {
        get: () => ({ id: "proof", status: "PASS", subject: merge }),
      },
      crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000001" },
      files: {
        root: "/project",
        read: (path: string) => files.get(path),
        write: files.set.bind(files),
        remove: files.delete.bind(files),
        inspect() {},
        lane: () => "worktree",
        list: () => [...files.keys()],
        lock: () => ({ release() {} }),
      },
      environment: {
        select: (names: readonly string[]) =>
          Object.fromEntries(
            names
              .filter((name) => name in row.source)
              .map((name) => [name, row.source[name]!]),
          ),
      },
      process: {
        cwd: "/project",
        resolve: (path: string) => ({ kind: "resolved", path }),
        run: (
          executable: { path: string },
          args: string[],
          options: { env: Readonly<Record<string, string>> },
        ) => {
          if (executable.path === "gh") seenEnvs.push(options.env);
          const stdout =
            args[0] === "pr"
              ? JSON.stringify({
                  state: "MERGED",
                  headRefName: lane.branch,
                  headRefOid: head,
                  baseRefName: "main",
                  mergeCommit: { oid: merge },
                  mergedAt: "2026-10-16T00:00:00Z",
                  url: pr,
                })
              : "";
          return Promise.resolve({
            stdout,
            exitCode: executable.path === "gh" ? 1 : 0,
            stderr: "",
            timedOut: false,
            truncated: false,
            outputEvidence: {
              stdout: { complete: true },
              stderr: { complete: true },
            },
          });
        },
      },
    };
    await expect(
      Promise.resolve(
        operations["lane.close"]!({
          input: { id: "work-1", pr: 1, receipt: "proof" },
          services,
          signal: new AbortController().signal,
          deadline: Number.MAX_SAFE_INTEGER,
        } as never),
      ),
    ).rejects.toThrow("INPUT_CONFLICT");
    expect(seenEnvs).toHaveLength(1);
    for (const env of seenEnvs) {
      for (const name of ghNames) {
        if (name in row.expected) expect(env[name]).toBe(row.expected[name]);
        else expect(name in env).toBe(false);
      }
    }
  }
}, 5000);
