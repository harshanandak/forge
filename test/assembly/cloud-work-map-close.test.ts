import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import manifest from "../../src/blocks/work/forge.block.json" with { type: "json" };
import closeSchema from "../../src/blocks/work/schemas/CloseInput.json" with { type: "json" };
import { ForgeFailure } from "../../src/contract/failure.ts";
import type {
  CloseInput,
  ItemRef,
  LeaseHeldContext,
  OperationDeclaration,
  ResultEnvelope,
  TrackerItem,
  UpdateItemInput,
} from "../../src/generated/types.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { respond } from "../../src/surface/result.ts";

const merge = "a".repeat(40);
const head = "b".repeat(40);
const url = "https://github.com/example/project/pull/7";
const input = { id: "example-1", pr: 7, reason: "Verified delivery" };
const device = "device-one";
const context: LeaseHeldContext = {
  variant: "leased",
  leaseMode: "held",
  actor: { kind: "agent", id: "builder" },
  project: { id: "cloud-project" },
  session: { id: "session-one", device },
  leaseGeneration: 3,
};
const request = { op: "issue.close", requestId: "close-one", input, context };
const timestamp = "2030-01-01T00:00:00Z";
const initial: TrackerItem = {
  id: input.id,
  title: "Deliver feature",
  status: "open",
  labels: ["release"],
  dependsOn: [],
  createdAt: timestamp,
  updatedAt: timestamp,
  revision: 5,
  lease: {
    subject: "issue:work-1",
    holder: { actor: context.actor, session: context.session },
    expiresAt: "2030-01-02T00:00:00Z",
    generation: context.leaseGeneration,
  },
  actualFiles: ["old.ts"],
  expectedFiles: ["future.ts"],
  filesAt: head,
};
type Command<T> = {
  op: string;
  requestId: string;
  input: T;
  context: LeaseHeldContext;
};
type FileUpdate = Pick<
  UpdateItemInput,
  "id" | "expectRevision" | "actualFiles" | "expectedFiles" | "filesAt"
>;
type Close = Command<Pick<CloseInput, "id" | "reason"> & { pr: number }>;
const learned = (paths: readonly string[] = ["new.ts", "old.ts"]) => ({
  actualFiles: paths,
  expectedFiles: paths,
  filesAt: merge,
});
const fileFields = (item: TrackerItem) => ({
  actualFiles: item.actualFiles,
  expectedFiles: item.expectedFiles,
  filesAt: item.filesAt,
});
const success = (result: TrackerItem): ResultEnvelope => ({
  ok: true,
  op: "issue.close",
  status: "OK",
  result,
  warnings: [],
});
const failure = (code: string): ResultEnvelope => ({
  ok: false,
  op: "issue.close",
  status: "FAIL",
  error: { code, message: code, retry: "never" },
  warnings: [],
});

function fixture({
  issue = initial,
  paths = ["new.ts"],
  link = url,
  truncated = false,
  pull = { state: "MERGED", url, merge, head },
  lostUpdate = false,
  lostClose = false,
  closeFailure = "",
  updateFailure = "",
}: {
  issue?: TrackerItem;
  paths?: readonly string[];
  link?: string;
  truncated?: boolean;
  pull?: { state: string; url: string; merge: string; head: string };
  lostUpdate?: boolean;
  lostClose?: boolean;
  closeFailure?: string;
  updateFailure?: string;
} = {}) {
  let row = issue;
  let accepted: { call: Close; result: ResultEnvelope } | undefined;
  let leaseLost = false;
  let events = 0;
  const calls: string[] = [];
  const reads: Command<ItemRef>[] = [];
  const updates: Command<FileUpdate>[] = [];
  const closes: Close[] = [];
  const deps = {
    project: {
      origin: "https://cloud.invalid",
      identity: "binding-one",
      project: context.project.id,
    },
    device,
    now: () => Date.parse(timestamp),
    repository: () => Promise.resolve("example/project"),
    show(call: Command<ItemRef>) {
      calls.push("show");
      reads.push(call);
      return Promise.resolve(row);
    },
    links(call: Command<ItemRef>) {
      calls.push("links");
      reads.push(call);
      return Promise.resolve({
        records: [
          { value: { relation: "delivers", url } },
          { value: { relation: "delivers", url: link } },
          { value: { relation: "references", url: "https://example.invalid" } },
        ],
        truncated,
      });
    },
    verify(given: string) {
      calls.push("verify");
      expect(given).toBe(url);
      return Promise.resolve(pull);
    },
    readFiles(pinned: string, source: string) {
      calls.push("diff");
      expect([pinned, source]).toEqual([merge, head]);
      return Promise.resolve(paths);
    },
    update(call: Command<FileUpdate>) {
      calls.push("update");
      updates.push(call);
      if (updateFailure) return Promise.resolve(failure(updateFailure));
      expect(call.input.expectRevision).toBe(row.revision);
      const { id, expectRevision, ...patch } = call.input;
      expect(id).toBe(input.id);
      row = { ...row, ...patch, revision: expectRevision + 1 };
      if (lostUpdate)
        return Promise.reject(new Error("Connection lost after update"));
      return Promise.resolve(success(row));
    },
    close(call: Close) {
      calls.push("close");
      closes.push(call);
      if (leaseLost) return Promise.resolve(failure("LEASE_STALE"));
      if (accepted) {
        return Promise.resolve(
          call.requestId === accepted.call.requestId
            ? accepted.result
            : failure("INPUT_CONFLICT"),
        );
      }
      if (closeFailure) return Promise.resolve(failure(closeFailure));
      row = { ...row, status: "closed", receipt: "evidence-1" };
      accepted = { call, result: success(row) };
      events++;
      if (lostClose)
        return Promise.reject(new Error("Connection lost after close"));
      return Promise.resolve(accepted.result);
    },
  };
  return {
    deps,
    calls,
    reads,
    updates,
    closes,
    row: () => row,
    result: () => {
      if (!accepted) throw new Error("No close was accepted");
      return accepted.result;
    },
    events: () => events,
    loseLease: () => {
      leaseLost = true;
    },
    run: (call: Close = request) => coordinateCloudClose(deps, call),
  };
}

type Run = (
  deps: ReturnType<typeof fixture>["deps"],
  call: Close,
) => Promise<ResultEnvelope>;
const coordinator = new URL(
  "../../src/assembly/work-map-close.ts",
  import.meta.url,
);
const coordinateCloudClose: Run = existsSync(coordinator)
  ? ((await import(coordinator.href)) as { coordinateCloudClose: Run })
      .coordinateCloudClose
  : (deps, call) => deps.close(call);

function expectLearningRefusal(result: ResultEnvelope, limit?: RegExp) {
  expect(result).toMatchObject({
    ok: false,
    status: "FAIL",
    error: { code: "MERGE_FILES_UNVERIFIABLE" },
  });
  expect(respond(result).exitCode).toBe(1);
  if (limit && !result.ok) expect(result.error.repair).toMatch(limit);
}

const paths = (count: number, width = 0) =>
  Array.from({ length: count }, (_, i) => `src/${i}-${"x".repeat(width)}.ts`);

test("cloud_close_saves_learning_before_close", async () => {
  const f = fixture();
  const reply = await f.run();
  expect(f.calls).toEqual([
    "show",
    "links",
    "verify",
    "diff",
    "update",
    "close",
  ]);
  expect(f.reads.map(({ context: scope, input: ref }) => [scope, ref])).toEqual(
    [
      [context, { id: input.id }],
      [context, { id: input.id }],
    ],
  );
  expect(f.updates).toEqual([
    {
      op: "issue.update",
      requestId: f.updates[0]!.requestId,
      context,
      input: { id: input.id, expectRevision: 5, ...learned() },
    },
  ]);
  expect(f.updates[0]!.requestId).toMatch(
    /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/,
  );
  expect(f.updates[0]!.requestId).not.toBe(request.requestId);
  expect(f.closes).toEqual([request]);
  expect(reply).toBe(f.result());
}, 5_000);

test("cloud_close_refuses_oversized_learning_without_writes", async () => {
  for (const options of [
    { paths: paths(1_025) },
    { issue: { ...initial, actualFiles: paths(1_024) }, paths: ["new.ts"] },
  ]) {
    const f = fixture(options);
    expectLearningRefusal(await f.run(), /1,?025.*1,?024/);
    expect(fileFields(f.row())).toEqual(fileFields(options.issue ?? initial));
    expect([f.updates, f.closes]).toEqual([[], []]);
  }
}, 5_000);

test("cloud_close_respects_final_expected_and_issue_byte_limits", async () => {
  for (const [options, limit] of [
    [{ paths: paths(256) }, /257.*256/],
    [
      {
        issue: { ...initial, body: "😀".repeat(20_000), labels: ["release"] },
        paths: paths(20, 80),
      },
      /80 KiB/,
    ],
  ] as const) {
    const f = fixture(options);
    expectLearningRefusal(await f.run(), limit);
    expect(fileFields(f.row())).toEqual(fileFields(options.issue ?? initial));
    expect([f.updates, f.closes]).toEqual([[], []]);
  }
  const f = fixture({
    issue: { ...initial, body: "😀".repeat(18_000) },
    paths: paths(255),
  });
  expect((await f.run()).ok).toBe(true);
  expect(f.row().expectedFiles).toHaveLength(256);
  expect(f.row().body).toBe("😀".repeat(18_000));
}, 5_000);

test("empty_diff_preserves_prior_cumulative_files", async () => {
  for (const prior of [[], ["old.ts"]]) {
    const f = fixture({ paths: [], issue: { ...initial, actualFiles: prior } });
    expect((await f.run()).ok).toBe(true);
    expect(fileFields(f.row())).toEqual(learned(prior));
    expect(f.calls.slice(-2)).toEqual(["update", "close"]);
  }
}, 5_000);

test("crash_after_update_before_close_replays_same_union", async () => {
  const f = fixture();
  const paused = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<never>();
  const pending = coordinateCloudClose(
    {
      ...f.deps,
      async update(call) {
        await f.deps.update(call);
        paused.resolve();
        return stopped.promise;
      },
    },
    request,
  );
  await Promise.race([paused.promise, pending]);
  expect(f.calls.at(-1)).toBe("update");
  expect(fileFields(f.row())).toEqual(learned());
  stopped.reject(new Error("Interrupted after persistence"));
  await pending;
  const restarted = fixture({ issue: f.row() });
  expect((await restarted.run()).ok).toBe(true);
  expect(restarted.updates).toHaveLength(0);
  expect(restarted.events()).toBe(1);
  expect(fileFields(restarted.row())).toEqual(learned());
}, 5_000);

test("close_failure_keeps_learning_and_reports_repair", async () => {
  const f = fixture({ closeFailure: "RECEIPT_INVALID" });
  const failed = await f.run();
  expect(failed).toMatchObject({
    ok: false,
    error: { code: "RECEIPT_INVALID" },
  });
  if (!failed.ok)
    expect(failed.error.repair).toMatch(
      /learning was saved.*issue.show.*issue.update/i,
    );
  expect(respond(failed).exitCode).toBe(1);
  expect(f.row()).toMatchObject({ ...learned(), status: "open" });
  expect(f.calls).toEqual([
    "show",
    "links",
    "verify",
    "diff",
    "update",
    "close",
  ]);
}, 5_000);

test("unknown_update_acceptance_requires_readback", async () => {
  const f = fixture({ lostUpdate: true });
  const first = await f.run();
  expect(first.ok).toBe(false);
  if (!first.ok) expect(first.error.repair).toContain("issue.show");
  expect(f.closes).toHaveLength(0);
  expect(fileFields(f.row())).toEqual(learned());
  expect(await f.run()).toBe(f.result());
  expect(f.calls.slice(-6)).toEqual([
    "show",
    "links",
    "verify",
    "diff",
    "show",
    "close",
  ]);
  expect([f.updates.length, f.events()]).toEqual([1, 1]);
}, 5_000);

test("unknown_close_acceptance_uses_worker_replay", async () => {
  const f = fixture({ lostClose: true });
  const first = await f.run();
  expect(first.ok).toBe(false);
  if (!first.ok) expect(first.error.repair).toContain(request.requestId);
  expect(f.row().status).toBe("closed");
  expect(await f.run()).toBe(f.result());
  expect(f.calls.slice(-2)).toEqual(["show", "close"]);
  expect(f.closes).toEqual([request, request]);
  expect([f.updates.length, f.events()]).toEqual([1, 1]);
  expect(await f.run({ ...request, requestId: "new-close" })).toEqual(
    failure("INPUT_CONFLICT"),
  );
  f.loseLease();
  const stale = await f.run();
  expect(stale).toEqual(failure("LEASE_STALE"));
  expect(respond(stale).exitCode).toBe(4);
  expect(f.events()).toBe(1);
}, 5_000);

test("client_invalid_evidence_learns_nothing", async () => {
  const wrongProject = fixture();
  expect(
    await wrongProject.run({
      ...request,
      context: { ...context, project: { id: "another-project" } },
    }),
  ).toMatchObject({ error: { code: "INPUT_CONFLICT" } });
  expect(wrongProject.calls).toEqual([]);
  const stale = fixture();
  expect(
    respond(
      await stale.run({
        ...request,
        context: { ...context, leaseGeneration: 2 },
      }),
    ).exitCode,
  ).toBe(4);
  expect(stale.calls).toEqual(["show"]);

  const raced = fixture({ updateFailure: "REVISION_CONFLICT" });
  const conflict = await raced.run();
  expect(conflict).toMatchObject({ error: { code: "REVISION_CONFLICT" } });
  expect(respond(conflict).exitCode).toBe(4);
  expect([raced.closes, raced.row()]).toEqual([[], initial]);

  for (const [options, code] of [
    [{ link: url.replace(/7$/, "8") }, "INPUT_INVALID"],
    [{ link: url.replace("example", "other") }, "INPUT_INVALID"],
    [{ truncated: true }, "MERGE_FILES_UNVERIFIABLE"],
    [{ pull: { state: "OPEN", url, merge, head } }, "MERGE_FILES_UNVERIFIABLE"],
    [
      { pull: { state: "MERGED", url, merge: "main", head } },
      "MERGE_FILES_UNVERIFIABLE",
    ],
    [{ paths: ["bad\\name.ts"] }, "MERGE_FILES_UNVERIFIABLE"],
  ] as const) {
    const f = fixture(options);
    expect(await f.run()).toMatchObject({ ok: false, error: { code } });
    expect([f.updates, f.closes, f.row()]).toEqual([[], [], initial]);
  }
}, 5_000);

test("learning_refusal_exits_1", async () => {
  const f = fixture();
  f.deps.readFiles = () =>
    Promise.reject(
      new ForgeFailure({
        code: "MERGE_FILES_UNVERIFIABLE",
        message: "Missing merge object",
        retry: "never",
        repair: `Fetch ${merge} and its parents from example/project`,
      }),
    );
  const invoke = () => f.run();
  expectLearningRefusal(await invoke(), new RegExp(merge));
  const handlers = createMcpHandlers(
    {
      list: () => [
        {
          op: request.op,
          admitted: true,
          inputSchema: closeSchema,
          declaration: manifest.operations[
            "issue.close"
          ] as OperationDeclaration,
          docs: { title: "Close", summary: "Close an issue" },
        },
      ],
      invoke,
    },
    { expose: ["issue.close"] },
    { context, requestId: request.requestId },
  );
  expect(await handlers.callTool("issue_close", input)).toMatchObject({
    ok: false,
    status: "FAIL",
    error: { code: "MERGE_FILES_UNVERIFIABLE" },
  });
}, 5_000);

test("cloud_close_rechecks_saved_learning_before_skipping_update", async () => {
  const saved = { ...initial, ...learned() };
  const f = fixture({ issue: saved });
  let current = saved;
  const reply = await coordinateCloudClose(
    {
      ...f.deps,
      show: () => Promise.resolve(current),
      readFiles(pinned, source) {
        current = { ...saved, expectedFiles: ["another.ts"], revision: 6 };
        return f.deps.readFiles(pinned, source);
      },
    },
    request,
  );
  expect(reply).toMatchObject({
    ok: false,
    error: { code: "REVISION_CONFLICT" },
  });
  expect(respond(reply).exitCode).toBe(4);
  expect([f.updates, f.closes]).toEqual([[], []]);
}, 5_000);
