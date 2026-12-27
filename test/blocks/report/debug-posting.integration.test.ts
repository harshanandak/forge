import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalState } from "../../../src/assembly/state.ts";
import type { StateRecord } from "../../../src/generated/types.ts";
import { dispatch, record } from "../../../src/surface/dispatch.ts";
import { LocalState as BuiltLocalState } from "../../assembly/existing-store.fixture.ts";
import { bindingFor } from "../../assembly/cloud-fixture.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";
import { withCommentFault } from "./counterfactuals.ts";
import {
  briefFor,
  latest,
  projectId,
  replacementId,
  savedReport,
  setLevel,
  tracker,
} from "./debug-fixtures.ts";
import { type open, readDeviceReport, reportFixture } from "./fixtures.ts";
import { fingerprint, keyFor, ok, summary } from "./probes.ts";

type Fixture = ReturnType<typeof reportFixture>;
type Opened = Awaited<ReturnType<typeof open>>;
type Tracker = Awaited<ReturnType<typeof tracker>>;
type Comment = StateRecord & { value: { id: string; body: string } };
const posting = (f: Fixture, key = fingerprint) =>
  readDeviceReport(f.device, "~builtin/forge-report-posting-v1", key);
const otherSummary = "Show a separate next action";
const setting = (t: Tracker) => ({
  level: "debug",
  tracker: t.storeId,
  fingerprint,
  issue: t.issue,
});
const configure = (cli: Opened["cli"], input: object) =>
  cli(["report", "configure", "--input", JSON.stringify(input)]);
const challenge = async (cli: Opened["cli"], input: object) =>
  approvalReply((await configure(cli, input)).envelope);

async function file(
  cli: Opened["cli"],
  count: number,
  message = summary,
  detail = false,
) {
  const filed = await cli([
    "report",
    "create",
    message,
    ...(detail ? ["--friction", "PrivateMarker"] : []),
  ]);
  expect(filed.exitCode).toBe(0);
  expect(ok(filed.envelope)).toStrictEqual({
    fingerprint: keyFor(message),
    count,
    promotion: "unpromoted",
  });
  expect(filed.envelope.warnings).toEqual([]);
}

async function approveLink(cli: Opened["cli"], t: Tracker) {
  const input = setting(t);
  const approval = await challenge(cli, input);
  expect((await configure(cli, { ...input, approval })).envelope).toMatchObject(
    {
      ok: true,
      result: { level: "debug" },
    },
  );
}

async function comments(f: Fixture, t: Tracker, id = t.issue) {
  let records: Comment[] = [];
  await f.withAssembly(
    async ({ call }) => {
      records = ok(await call("issue.comments", { id })).records as Comment[];
    },
    undefined,
    t.root,
  );
  return records;
}

function body(bundle: unknown) {
  return briefFor(bundle as Parameters<typeof briefFor>[0]);
}

async function showPosting(cli: Opened["cli"], key: string, posting: string) {
  const shown = await cli(["report", "show", key, "--bundle"]);
  expect(shown.exitCode, "public show reports delivery").toBe(0);
  expect(ok(shown.envelope)).toMatchObject({ posting });
}

test("R2 posts only the next occurrence of the approved device report", async () => {
  using f = reportFixture();
  using foreign = reportFixture();
  const t = await tracker(f);
  const substitute = await tracker(f, replacementId);
  await f.withAssembly(async ({ assembly, cli }) => {
    await setLevel(cli, "debug");
    await file(cli, 1);
    await file(cli, 1, otherSummary);
    const input = setting(t);
    const approval = await challenge(cli, input);
    for (const changed of [
      { fingerprint: keyFor(otherSummary) },
      { issue: t.another },
      { tracker: substitute.storeId },
    ]) {
      expect(
        (await configure(cli, { ...input, ...changed, approval })).envelope,
      ).toMatchObject({ ok: false, error: { code: "APPROVAL_REQUIRED" } });
    }
    expect(
      (
        await configure(cli, {
          ...input,
          fingerprint: keyFor("Unknown fingerprint"),
          approval,
        })
      ).envelope,
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect((await configure(cli, { ...input, approval })).envelope.ok).toBe(
      true,
    );
    await foreign.withAssembly(async ({ options }) => {
      expect(
        await dispatch(
          assembly.catalog,
          "report.create",
          { message: summary },
          { caller: "human", context: options.context ?? {} },
        ),
      ).toMatchObject({ ok: false, error: { code: "INPUT_CONFLICT" } });
    });
    const rejected = await cli([
      "report",
      "create",
      "--input",
      JSON.stringify({ message: summary, tracker: substitute.storeId }),
    ]);
    expect(rejected.envelope).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
    await file(cli, 2, otherSummary);
    expect(await comments(f, t), "linking never posts an older bundle").toEqual(
      [],
    );
    writeFileSync(t.manifest, JSON.stringify({ schema: 1, id: replacementId }));
    await file(cli, 2);
    expect(
      await comments(f, t),
      "a replaced tracker cannot receive writes",
    ).toEqual([]);
    writeFileSync(t.manifest, JSON.stringify({ schema: 1, id: projectId }));
    await file(cli, 3, summary, true);
    await showPosting(cli, fingerprint, "posted");
    await showPosting(cli, keyFor(otherSummary), "unlinked");
  });
  const chosen = await comments(f, t);
  expect(JSON.stringify(chosen)).not.toContain("PrivateMarker");
  expect(
    chosen,
    "R2 approved target received exactly one comment",
  ).toHaveLength(1);
  expect(chosen[0]?.value.body).toBe(body(latest(await savedReport(f))?.value));
  for (const target of [t.another])
    expect(await comments(f, t, target)).toEqual([]);
  expect(await comments(f, substitute)).toEqual([]);
  expect((await posting(f, keyFor(otherSummary))).row?.value).toMatchObject({
    status: "unlinked",
    revision: 2,
  });
}, 30_000);

test("R6 sends the complete bundle to the pinned local tracker and refuses a new binding", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  const cwd = await tracker(f, replacementId);
  expect(cwd.issue).toBe(t.issue);
  let fetches = 0;
  const providers = {
    cloudLogin: {
      fetch: () => {
        fetches++;
        throw Error("Unexpected network call");
      },
    },
  };
  await f.withAssembly(
    async ({ cli }) => {
      await file(cli, 1);
      await approveLink(cli, t);
      await file(cli, 2);
      const posted = await comments(f, t);
      expect(posted, "R6 pinned local tracker received a comment").toHaveLength(
        1,
      );
      const comment = posted[0]!;
      const expected = body(latest(await savedReport(f))?.value);
      expect(comment.value.body).toBe(expected);
      expect(Buffer.byteLength(comment.value.body)).toBeLessThanOrEqual(
        32 * 1024,
      );
      expect((await posting(f)).row?.value).toMatchObject({
        status: "posted",
        revision: 2,
        commentId: comment.key,
      });
      const snapshot = async () => {
        const state = new LocalState(join(t.root, ".forge", "state.sqlite"));
        try {
          const owner = (await state.open(false))!;
          return {
            rows: owner.list("forge/work"),
            events: owner.events("forge/work"),
          };
        } finally {
          await state.close();
        }
      };
      const before = await snapshot();
      await showPosting(cli, fingerprint, "posted");
      expect(await snapshot()).toEqual(before);
      expect(await comments(f, t)).toEqual(posted);
      expect(await comments(f, cwd)).toEqual([]);
      writeFileSync(
        join(t.root, ".forge", "cloud.json"),
        JSON.stringify(bindingFor({ identity: projectId })),
      );
      await file(cli, 3);
      expect((await posting(f)).row?.value).toMatchObject({
        status: "failed",
        revision: 3,
        code: "TRACKER_REFUSED",
      });
      await showPosting(cli, fingerprint, "failed");
      const local = new LocalState(join(t.root, ".forge", "state.sqlite"));
      try {
        const owner = await local.open(false);
        expect(owner?.list("forge/work", "comment:")).toEqual(posted);
      } finally {
        await local.close();
      }
    },
    providers,
    cwd.root,
  );
  expect(fetches).toBe(0);
}, 30_000);

test.each(["refused", "lost acknowledgement", "altered body"] as const)(
  "R7 a %s preserves the occurrence and records a verified delivery outcome",
  async (fault) => {
    using f = reportFixture();
    const altered = fault === "altered body";
    const older = fault === "lost acknowledgement" ? 98 : 0;
    const t = await tracker(f, projectId, older);
    await f.withAssembly(async ({ cli }) => {
      await file(cli, 1);
      await approveLink(cli, t);
      await withCommentFault(fault, async (attempts) => {
        await file(cli, 2);
        const refused = fault === "refused";
        const saved = await posting(f);
        expect(
          saved.row?.value,
          "R7 records failed or uncertain delivery",
        ).toMatchObject({
          status: refused ? "failed" : "uncertain",
          revision: 2,
          code: refused ? "COMMENT_REFUSED" : "DELIVERY_UNCERTAIN",
        });
        await showPosting(cli, fingerprint, refused ? "failed" : "uncertain");
        expect(attempts()).toBe(1);
        expect(JSON.stringify(saved)).not.toContain(
          "FixturePrivateWriterDetail",
        );
        expect(
          saved.events.some(({ data }) => record(data)?.status === "posted"),
        ).toBe(false);
        const first = (await comments(f, t)).slice(older);
        expect(first).toHaveLength(refused ? 0 : 1);
        if (!refused) {
          const original = body(latest(await savedReport(f))?.value);
          expect(first[0]?.value.body).toBe(
            altered ? original.replace('"v": 1', '"v": 2') : original,
          );
        }

        if (older)
          writeFileSync(
            t.manifest,
            JSON.stringify({ schema: 1, id: replacementId }),
          );
        await file(cli, 3);
        if (older) {
          const blocked = await posting(f);
          expect(
            blocked.row?.value,
            "temporary refusal preserves the original receipt",
          ).toMatchObject({
            status: "uncertain",
            revision: 2,
            commentId: first[0]?.key,
          });
          expect(
            blocked.rows.find(({ key }) => key === `failed/${fingerprint}`)
              ?.value,
          ).toEqual({
            status: "failed",
            revision: 3,
            code: "TRACKER_REFUSED",
          });
          await showPosting(cli, fingerprint, "failed");
          writeFileSync(
            t.manifest,
            JSON.stringify({ schema: 1, id: projectId }),
          );
          await file(cli, 4);
        }
        const after = (await comments(f, t)).slice(older);
        const settled = await posting(f);
        if (!refused)
          expect(
            settled.events.some(({ data }) => {
              const receipt = record(data);
              return (
                receipt?.status === "posted" &&
                receipt.revision === 2 &&
                receipt.commentId === first[0]?.key
              );
            }),
            "R7 reconciles only the complete original body",
          ).toBe(!altered);
        expect(after).toHaveLength(refused ? 1 : 2);
        expect(after.slice(0, first.length)).toEqual(first);
        expect(after.at(-1)?.value.body).toBe(
          body(latest(await savedReport(f))?.value),
        );
        expect(settled.row?.value).toMatchObject({
          status: "posted",
          revision: older ? 4 : 3,
          commentId: after.at(-1)?.key,
        });
      });
    });
  },
  30_000,
);

test("R7 concurrent occurrences serialize pending claims for one fingerprint", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await f.withAssembly(async ({ cli }) => {
    await file(cli, 1);
    await approveLink(cli, t);
    await f.withAssembly(async ({ call }) => {
      const results = await Promise.all([
        cli(["report", "create", summary]).then(({ envelope }) => envelope),
        call("report.create", { message: summary }),
      ]);
      expect(results.map((result) => Number(ok(result).count)).sort()).toEqual([
        2, 3,
      ]);
    });
  });
  const saved = await posting(f);
  expect(
    saved.row?.value,
    "R7 concurrent delivery records a posted revision",
  ).toMatchObject({
    status: "posted",
    revision: 3,
  });
  let pending: unknown;
  const claimed = new Set<unknown>();
  for (const { data } of saved.events) {
    const value = record(data);
    if (value?.status === "pending") {
      expect(pending).toBeUndefined();
      expect(claimed.has(value.revision)).toBe(false);
      claimed.add(value.revision);
      pending = value.revision;
    } else if (value?.status === "posted") {
      expect(value.revision).toBe(pending);
      pending = undefined;
    }
  }
  expect(pending).toBeUndefined();
  const posted = await comments(f, t);
  expect(posted).toHaveLength(claimed.size);
  expect(new Set(posted.map(({ value }) => value.body)).size).toBe(
    posted.length,
  );
}, 30_000);

test("a changed approval during writer preparation stops the comment append", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  const url = new URL(
    "../../../dist/src/adapters/node-runtime/isolation.js",
    import.meta.url,
  );
  const { nodeRunIsolation } = (await import(
    url.href
  )) as typeof import("../../../src/adapters/node-runtime/isolation.ts");
  const open: typeof nodeRunIsolation.open = Reflect.get(
    nodeRunIsolation,
    "open",
  );
  await f.withAssembly(async ({ cli }) => {
    await file(cli, 1);
    await approveLink(cli, t);
    const gate = spyOn(nodeRunIsolation, "open").mockImplementation(
      async () => {
        if (record((await posting(f)).row?.value)?.status === "pending") {
          gate.mockRestore();
          await setLevel(cli, "local");
        }
        return open.call(nodeRunIsolation);
      },
    );
    try {
      await file(cli, 2);
    } finally {
      gate.mockRestore();
    }
  });
  expect(await comments(f, t), "approval changed before append").toEqual([]);
  expect((await posting(f)).row?.value).toMatchObject({
    status: "failed",
    revision: 2,
    code: "APPROVAL_CHANGED",
  });
}, 30_000);

test.each(["project", "schema-less"])(
  "a %s tracker replaced before writable acquisition records a definite refusal",
  async (kind) => {
    using f = reportFixture();
    const t = await tracker(f);
    const donor = await tracker(f, replacementId);
    const replacement = join(donor.root, ".forge/state.sqlite");
    if (kind === "schema-less") {
      unlinkSync(replacement);
      const db = new Database(replacement);
      db.exec("PRAGMA user_version=0; VACUUM");
      db.close();
    }
    const bytes = readFileSync(replacement);
    expect(bytes.length).toBeGreaterThan(0);
    await f.withAssembly(async ({ cli }) => {
      await file(cli, 1);
      await approveLink(cli, t);
      const acquire = Reflect.get(BuiltLocalState.prototype, "acquire");
      let swapped = false;
      const hook = spyOn(
        BuiltLocalState.prototype,
        "acquire",
      ).mockImplementation(async function (
        this: BuiltLocalState,
        write,
        signal,
      ) {
        const identity = record(
          (await this.open(false, signal))?.get(
            "forge/core-project",
            "identity",
          )?.value,
        );
        if (write && !swapped && identity?.id === t.storeId) {
          swapped = true;
          cpSync(replacement, join(t.root, ".forge/state.sqlite"));
        }
        return acquire.call(this, write, signal);
      });
      try {
        await file(cli, 2);
        expect(swapped).toBe(true);
        expect(readFileSync(join(t.root, ".forge/state.sqlite"))).toEqual(
          bytes,
        );
        expect((await posting(f)).row?.value).toMatchObject({
          status: "failed",
          code: "TRACKER_REFUSED",
        });
      } finally {
        hook.mockRestore();
      }
    });
  },
  30_000,
);
