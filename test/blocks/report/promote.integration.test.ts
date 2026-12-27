import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalState } from "../../../src/assembly/state.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { dispatch, record } from "../../../src/surface/dispatch.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";
import { replacementId, tracker } from "./debug-fixtures.ts";
import type { StateOwner } from "../../../src/core/state/index.ts";
import {
  type open,
  readDeviceReport,
  reportFixture,
  withDeviceReportState,
} from "./fixtures.ts";
import { fingerprint, keyFor, ok, summary } from "./probes.ts";

type Fixture = ReturnType<typeof reportFixture>;
type Opened = Awaited<ReturnType<typeof open>>;
type Tracker = Awaited<ReturnType<typeof tracker>>;
type Row = Record<string, unknown>;
const settingsNamespace = "~builtin/forge-report-settings-v1";
const postingNamespace = "~builtin/forge-report-posting-v1";

async function configure(cli: Opened["cli"], input: object) {
  const first = await cli([
    "report",
    "configure",
    "--input",
    JSON.stringify(input),
  ]);
  const approval = approvalReply(first.envelope);
  const reply = await cli([
    "report",
    "configure",
    "--input",
    JSON.stringify({ ...input, approval }),
  ]);
  expect(reply.envelope).toMatchObject({ ok: true });
  return reply.envelope;
}

async function pinTracker(
  cli: Opened["cli"],
  t: Tracker,
  level: "debug" | "local" = "debug",
) {
  return configure(cli, { level, tracker: t.storeId });
}

async function file(cli: Opened["cli"], count: number) {
  const reply = await cli(["report", "create", summary]);
  expect(ok(reply.envelope)).toMatchObject({ fingerprint, count });
}

const promote = (cli: Opened["cli"]) => cli(["report", "promote", fingerprint]);

async function trackerItems(f: Fixture, t: Tracker) {
  let items: Row[] = [];
  await f.withAssembly(
    async ({ call }) => {
      items = ok(await call("issue.list", { limit: 1000 })).items as Row[];
    },
    undefined,
    t.root,
  );
  return items;
}

const promoted = (items: Row[]) =>
  items.filter(
    (item) => typeof item.body === "string" && item.body.includes(fingerprint),
  );

async function links(f: Fixture) {
  const { row } = await readDeviceReport(
    f.device,
    settingsNamespace,
    "settings",
  );
  return record(record(row?.value)?.links) ?? {};
}

async function comments(f: Fixture, t: Tracker, id: string) {
  let records: Row[] = [];
  await f.withAssembly(
    async ({ call }) => {
      records = ok(await call("issue.comments", { id })).records as Row[];
    },
    undefined,
    t.root,
  );
  return records;
}

async function withSettingsFailure(run: () => Promise<void>) {
  const state = new URL(
    "../../../dist/src/core/state/index.js",
    import.meta.url,
  );
  const contract = new URL(
    "../../../dist/src/contract/failure.js",
    import.meta.url,
  );
  const { StateOwner } = (await import(
    state.href
  )) as typeof import("../../../src/core/state/index.ts");
  const { ForgeFailure } = (await import(
    contract.href
  )) as typeof import("../../../src/contract/failure.ts");
  const put: typeof StateOwner.prototype.put = Reflect.get(
    StateOwner.prototype,
    "put",
  );
  let armed = true;
  StateOwner.prototype.put = function (ns, key, value, actor, options) {
    if (armed && ns === settingsNamespace && key === "settings") {
      armed = false;
      throw new ForgeFailure({
        code: "UNAVAILABLE",
        message: "FixturePrivateWriterDetail",
        retry: "safe",
      });
    }
    return put.call(this, ns, key, value, actor, options);
  };
  try {
    await run();
  } finally {
    StateOwner.prototype.put = put;
  }
}

test("promote-creates-one-issue-and-links", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(async ({ cli }) => {
    await pinTracker(cli, t);
    expect(
      (await cli(["report", "create", summary, "--intent", "PrivateMarker"]))
        .exitCode,
    ).toBe(0);
    const reply = await promote(cli);
    expect(reply.envelope).toMatchObject({
      ok: true,
      op: "report.promote",
      result: { created: true, count: 1 },
    });
    const issue = String(ok(reply.envelope).issue);
    expect(issue).not.toBe(t.issue);
    expect(issue).not.toBe(t.another);
    const mine = promoted(await trackerItems(f, t));
    expect(JSON.stringify(mine)).not.toContain("PrivateMarker");
    expect(mine.map((item) => item.id)).toEqual([issue]);
    expect(mine[0]?.body).toContain(fingerprint);
    expect(mine[0]?.body).toContain(summary);
    expect(mine[0]?.body).toContain("count: 1");
    expect(await links(f)).toEqual({ [fingerprint]: issue });
  });
}, 30_000);

test("promote-second-call-same-issue", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(async ({ assembly, cli, options }) => {
    await pinTracker(cli, t);
    await file(cli, 1);
    const handlers = createMcpHandlers(
      assembly.mcpCatalog,
      assembly.exposure,
      options,
    );
    expect(handlers.listTools().map(({ name }) => name)).not.toContain(
      "report_promote",
    );
    expect(
      await handlers.callTool("catalog_call", {
        op: "report.promote",
        input: { fingerprint },
      }),
    ).toMatchObject({ ok: false, error: { code: "UNKNOWN_COMMAND" } });
    const first = await promote(cli);
    expect(first.envelope).toMatchObject({
      ok: true,
      result: { created: true, count: 1 },
    });
    const issue = String(ok(first.envelope).issue);
    const second = await promote(cli);
    expect(second.envelope).toMatchObject({
      ok: true,
      result: { issue, created: false, count: 1 },
    });
    expect(promoted(await trackerItems(f, t)).map((item) => item.id)).toEqual([
      issue,
    ]);
    expect(await links(f)).toEqual({ [fingerprint]: issue });
    await dispatch(
      assembly.catalog,
      "report.promote",
      { fingerprint: keyFor("Promote absent fingerprint") },
      options,
    ).then((reply) =>
      expect(reply).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } }),
    );
  });
}, 30_000);

test("promote-no-tracker-refuses", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(async ({ cli }) => {
    await file(cli, 1);
    expect((await promote(cli)).envelope).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
    await configure(cli, { level: "debug" });
    expect((await promote(cli)).envelope).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
    expect(await links(f)).toEqual({});
    expect(promoted(await trackerItems(f, t))).toEqual([]);
  });
}, 30_000);

test("promote-tracker-failure-no-partial-link", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(async ({ cli }) => {
    await pinTracker(cli, t);
    await file(cli, 1);
    writeFileSync(t.manifest, JSON.stringify({ schema: 1, id: replacementId }));
    expect((await promote(cli)).envelope).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
    expect(await links(f)).toEqual({});
    expect(promoted(await trackerItems(f, t))).toEqual([]);
    expect(await trackerItems(f, t)).toHaveLength(2);
  });
}, 30_000);

test("promote-retry-after-crash-mints-no-duplicate", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(async ({ cli }) => {
    await pinTracker(cli, t);
    await file(cli, 1);
    await withSettingsFailure(async () => {
      const failed = await promote(cli);
      expect(failed.envelope).toMatchObject({ ok: false });
      expect(JSON.stringify(failed.envelope)).not.toContain(
        "FixturePrivateWriterDetail",
      );
    });
    const first = promoted(await trackerItems(f, t));
    expect(first).toHaveLength(1);
    const issue = String(first[0]?.id);
    expect(await links(f)).toEqual({});
    const journal = await readDeviceReport(
      f.device,
      postingNamespace,
      `promote/${fingerprint}`,
    );
    expect(journal.row?.value).toMatchObject({ status: "uncertain" });
    expect(String(record(journal.row?.value)?.commentId)).toContain("issue:");
    const retry = await promote(cli);
    expect(retry.envelope).toMatchObject({
      ok: true,
      result: { issue, created: false, count: 1 },
    });
    expect(promoted(await trackerItems(f, t)).map((item) => item.id)).toEqual([
      issue,
    ]);
    expect(await links(f)).toEqual({ [fingerprint]: issue });
  });
}, 30_000);

test("later-hits-raise-store-count-only", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(async ({ cli }) => {
    await pinTracker(cli, t);
    await file(cli, 1);
    const first = await promote(cli);
    expect(first.envelope).toMatchObject({
      ok: true,
      result: { created: true, count: 1 },
    });
    const issue = String(ok(first.envelope).issue);
    await pinTracker(cli, t, "local");
    await file(cli, 2);
    await file(cli, 3);
    await pinTracker(cli, t, "debug");
    const again = await promote(cli);
    expect(again.envelope).toMatchObject({
      ok: true,
      result: { issue, created: false, count: 3 },
    });
    expect(promoted(await trackerItems(f, t)).map((item) => item.id)).toEqual([
      issue,
    ]);
    expect(await comments(f, t, issue)).toEqual([]);
  });
}, 30_000);

test("promote_ignores_unrelated_issue_mentioning_fingerprint", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  let unrelated = "";
  await f.withAssembly(
    async ({ call }) => {
      unrelated = String(
        ok(
          await call("issue.create", {
            title: "Unrelated mention",
            body: `see ${fingerprint} for context`,
          }),
        ).id,
      );
    },
    undefined,
    t.root,
  );
  await f.withAssembly(async ({ cli }) => {
    await pinTracker(cli, t);
    await file(cli, 1);
    const reply = await promote(cli);
    expect(reply.envelope).toMatchObject({
      ok: true,
      result: { created: true, count: 1 },
    });
    const issue = String(ok(reply.envelope).issue);
    expect(issue).not.toBe(unrelated);
    const items = await trackerItems(f, t);
    expect(
      items
        .filter((item) => item.title === `Field report ${fingerprint}`)
        .map((item) => item.id),
    ).toEqual([issue]);
    expect(await links(f)).toEqual({ [fingerprint]: issue });
  });
}, 30_000);

test("promote_retry_after_lost_link_reuses_created_issue", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(async ({ cli }) => {
    await pinTracker(cli, t);
    await file(cli, 1);
    await withSettingsFailure(async () => {
      const failed = await promote(cli);
      expect(failed.envelope).toMatchObject({ ok: false });
    });
    const first = promoted(await trackerItems(f, t));
    expect(first).toHaveLength(1);
    const issue = String(first[0]?.id);
    const journal = await readDeviceReport(
      f.device,
      postingNamespace,
      `promote/${fingerprint}`,
    );
    expect(record(journal.row?.value)?.issue).toBe(issue);
    const key = `issue:work-${issue.slice(issue.lastIndexOf("-") + 1)}`;
    const state = new LocalState(join(t.root, ".forge", "state.sqlite"));
    try {
      const owner = (await state.open(true))!;
      const row = owner.get("forge/work", key)!;
      owner.put(
        "forge/work",
        key,
        { ...record(row.value), body: "edited" },
        { kind: "human", id: "fixture" },
        { expectRevision: row.revision },
      );
    } finally {
      await state.close();
    }
    const retry = await promote(cli);
    expect(retry.envelope).toMatchObject({
      ok: true,
      result: { issue, created: false, count: 1 },
    });
    const items = await trackerItems(f, t);
    expect(
      items
        .filter((item) => item.title === `Field report ${fingerprint}`)
        .map((item) => item.id),
    ).toEqual([issue]);
    expect(await links(f)).toEqual({ [fingerprint]: issue });
  });
}, 30_000);

test("concurrent_promote_same_fingerprint_creates_one_issue", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(async ({ cli, call }) => {
    await pinTracker(cli, t);
    await file(cli, 1);
    const results = await Promise.all([
      promote(cli).then((reply) => reply.envelope),
      call("report.promote", { fingerprint }),
    ]);
    const items = await trackerItems(f, t);
    const exact = items.filter(
      (item) => item.title === `Field report ${fingerprint}`,
    );
    expect(exact).toHaveLength(1);
    const issue = String(exact[0]?.id);
    for (const result of results)
      if (result.ok) expect(ok(result).issue).toBe(issue);
    expect(results.some((result) => result.ok)).toBe(true);
    const retry = await promote(cli);
    expect(retry.envelope).toMatchObject({
      ok: true,
      result: { issue, created: false, count: 1 },
    });
  });
}, 30_000);

async function withSettingsGetFault(
  writer: StateOwner,
  replacement: string,
  run: () => Promise<void>,
) {
  const state = new URL(
    "../../../dist/src/core/state/index.js",
    import.meta.url,
  );
  const { StateOwner: DistOwner } = (await import(
    state.href
  )) as typeof import("../../../src/core/state/index.ts");
  const get: typeof DistOwner.prototype.get = Reflect.get(
    DistOwner.prototype,
    "get",
  );
  let seen = 0;
  DistOwner.prototype.get = function (ns, key) {
    const row = get.call(this, ns, key);
    if (ns === settingsNamespace && key === "settings") {
      seen++;
      if (seen === 2 && row)
        writer.put(
          ns,
          key,
          { ...record(row.value), links: { [fingerprint]: replacement } },
          { kind: "human", id: "fixture" },
          { expectRevision: row.revision },
        );
    }
    return row;
  };
  try {
    await run();
  } finally {
    DistOwner.prototype.get = get;
  }
}

test("promote_linked_return_rereads_changed_link", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(async ({ cli }) => {
    await pinTracker(cli, t);
    await file(cli, 1);
    const first = await promote(cli);
    expect(first.envelope).toMatchObject({
      ok: true,
      result: { created: true },
    });
    const writerState = LocalState.deviceRecords(f.device);
    const writer = (await writerState.open(true))!;
    try {
      await withSettingsGetFault(writer, t.another, async () => {
        const reply = await promote(cli);
        expect(reply.envelope).toMatchObject({
          ok: false,
          error: { code: "INPUT_CONFLICT" },
        });
      });
    } finally {
      await writerState.close();
    }
    expect(await links(f)).toEqual({ [fingerprint]: t.another });
  });
}, 30_000);

test("promote_adopts_existing_from_truncated_page", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(async ({ cli }) => {
    await pinTracker(cli, t);
    await file(cli, 1);
    await withSettingsFailure(async () => {
      const failed = await promote(cli);
      expect(failed.envelope).toMatchObject({ ok: false });
    });
    const first = promoted(await trackerItems(f, t));
    expect(first).toHaveLength(1);
    const issue = String(first[0]?.id);
    await withDeviceReportState(f.device, async (state) => {
      const owner = (await state.open(true))!;
      const journalKey = `promote/${fingerprint}`;
      const row = owner.get(postingNamespace, journalKey)!;
      const value = { ...record(row.value) };
      delete value.issue;
      owner.put(
        postingNamespace,
        journalKey,
        value,
        {
          kind: "human",
          id: "fixture",
        },
        { expectRevision: row.revision },
      );
    });
    const state = new LocalState(join(t.root, ".forge", "state.sqlite"));
    try {
      const owner = (await state.open(true))!;
      owner.putMany(
        "forge/work",
        Array.from({ length: 1001 }, (_, index) => {
          const n = 100 + index;
          return {
            key: `issue:work-${n}`,
            value: {
              id: `work-${n}`,
              prefix: "fixture",
              title: `filler ${n}`,
              status: "open",
              labels: [],
              dependsOn: [],
              createdAt: new Date().toISOString(),
            },
            expectRevision: 0,
          };
        }),
        { kind: "human", id: "fixture" },
      );
    } finally {
      await state.close();
    }
    const retry = await promote(cli);
    expect(retry.envelope).toMatchObject({
      ok: true,
      result: { issue, created: false, count: 1 },
    });
    expect(await links(f)).toEqual({ [fingerprint]: issue });
  });
}, 30_000);

test("promote_existing_digest_mismatch_fails_closed", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(
    async ({ call }) => {
      ok(
        await call("issue.create", {
          title: `Field report ${fingerprint}`,
          body: `${fingerprint}\ncount: 999\n${summary}`,
        }),
      );
    },
    undefined,
    t.root,
  );
  await f.withAssembly(async ({ cli }) => {
    await pinTracker(cli, t);
    await file(cli, 1);
    const reply = await promote(cli);
    expect(reply.envelope).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
    expect(await links(f)).toEqual({});
    const items = await trackerItems(f, t);
    expect(
      items.filter((item) => item.title === `Field report ${fingerprint}`),
    ).toHaveLength(1);
  });
}, 30_000);

test("promote_existing_invalid_issue_id_fails_closed", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  let created = "";
  await f.withAssembly(
    async ({ call }) => {
      created = String(
        ok(
          await call("issue.create", {
            title: `Field report ${fingerprint}`,
            body: `${fingerprint}\ncount: 1\n${summary}`,
          }),
        ).id,
      );
    },
    undefined,
    t.root,
  );
  const key = `issue:work-${created.slice(created.lastIndexOf("-") + 1)}`;
  const state = new LocalState(join(t.root, ".forge", "state.sqlite"));
  try {
    const owner = (await state.open(true))!;
    const row = owner.get("forge/work", key)!;
    owner.put(
      "forge/work",
      key,
      { ...record(row.value), id: "bogus id" },
      { kind: "human", id: "fixture" },
      { expectRevision: row.revision },
    );
  } finally {
    await state.close();
  }
  await f.withAssembly(async ({ cli }) => {
    await pinTracker(cli, t);
    await file(cli, 1);
    const reply = await promote(cli);
    expect(reply.envelope).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
    expect(await links(f)).toEqual({});
    const items = await trackerItems(f, t);
    expect(
      items.filter((item) => item.title === `Field report ${fingerprint}`),
    ).toHaveLength(1);
  });
}, 30_000);

test("promote_after_link_removed_reconciles_instead_of_refusing_active_claim", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(async ({ cli }) => {
    await pinTracker(cli, t);
    await file(cli, 1);
    const first = await promote(cli);
    expect(first.envelope).toMatchObject({
      ok: true,
      result: { created: true },
    });
    const issue = String(ok(first.envelope).issue);
    await withDeviceReportState(f.device, async (state) => {
      const owner = (await state.open(true))!;
      const row = owner.get(settingsNamespace, "settings")!;
      owner.put(
        settingsNamespace,
        "settings",
        { ...record(row.value), links: {} },
        { kind: "human", id: "fixture" },
        { expectRevision: row.revision },
      );
    });
    const retry = await promote(cli);
    expect(retry.envelope).toMatchObject({
      ok: true,
      result: { issue, created: false, count: 1 },
    });
    expect(await links(f)).toEqual({ [fingerprint]: issue });
  });
}, 30_000);
