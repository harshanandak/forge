import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { createProcessPort } from "../../src/adapters/process/index.ts";
import { resolveOutside } from "../../src/assembly/providers.ts";
import type { LeaseRecord } from "../../src/generated/types.ts";
import { laneGit } from "../blocks/l7-work/lane-repository-fixture.ts";
import { gitFixtureDirectory } from "../fixtures/git-resolution.ts";
import {
  evidenceConsumerFixture,
  pr,
  refused,
  writes,
} from "./lane-evidence-consumer-driver.ts";

setDefaultTimeout(60_000);
const { setup, cleanTests, cleanTemplates } = evidenceConsumerFixture();
afterEach(cleanTests);
afterAll(cleanTemplates);

test("ci-observe reconciles an INTERNAL response after reserve committed", async () => {
  const f = setup();
  const out = await f.run("internal-reserve");
  refused(out, "reserve", "INTERNAL", "reconcile-pending");
  expect(out.data("committed")).toEqual([1]);
  expect(out.data("pr.state")).toEqual([]);
  expect(f.show().evidence).toMatchObject({
    revision: 1,
    value: { phase: "reserved", actions: 1 },
  });
});

test("ci-observe settles a lease claimed by the same MCP session", async () => {
  const f = setup();
  const { holder } = f.show().lease as LeaseRecord;
  f.cli.forge(["issue", "release", f.context.issue]);
  const { createAssembly, localContext } = await import("#built-assembly");
  const { dispatch } = await import("#built-dispatch");
  const assembly = await createAssembly({
    root: f.cli.repo,
    deviceRoot: join(f.cli.repo, "..", "device"),
    oneShot: true,
  });
  const actor = { kind: "agent", id: "mcp" } as const;
  try {
    const context = localContext(assembly, actor, holder.session.id);
    const claimed = await dispatch(
      assembly.catalog,
      "issue.claim",
      { id: f.context.issue },
      {
        caller: "agent",
        context: { ...context, session: holder.session },
      },
    );
    expect(claimed.ok).toBe(true);
  } finally {
    await assembly.close();
  }
  expect(f.show().lease).toMatchObject({
    holder: { actor, session: holder.session },
  });
  const out = await f.run();
  expect(out.result.status).toBe("ci-observed");
  expect(f.show().evidence).toMatchObject({
    revision: 2,
    updatedBy: holder.actor,
    value: { phase: "settled", holder },
  });
});

test.each(["same", "head", "kind", "generation"])(
  "ci-observe refuses pending evidence with %s binding",
  async (fault) => {
    const f = setup();
    f.seed(
      fault === "kind" ? "gate" : "ci-observe",
      undefined,
      fault === "head" ? "a".repeat(40) : f.context.head,
    );
    const before = f.show().evidence;
    if (fault === "generation") {
      const generation = f.generation();
      f.cli.forge(["issue", "release", f.context.issue]);
      f.cli.forge(["issue", "claim", f.context.issue]);
      expect(f.generation()).toBe(generation + 1);
    }
    const out = await f.run();
    refused(out, "authority", "INPUT_CONFLICT", "reconcile-pending");
    expect(writes(out)).toEqual([]);
    expect(out.data("pr.state")).toEqual([]);
    expect(f.show().evidence).toEqual(before);
  },
);

test.each([
  ["pre-effect-head", "pre-effect", "CONTEXT_MISMATCH", 0, 1],
  ["pre-effect-pr", "pre-effect", "PR_IDENTITY_MISMATCH", 0, 1],
  ["pre-effect-release", "pre-effect", "LEASE_NOT_HELD", 0, 1],
  ["pre-effect-stop", "pre-effect", "LANE_STOPPED", 0, 1],
  ["post-observe-head", "settle", "CONTEXT_MISMATCH", 1, 1],
  ["post-observe-release", "settle", "LEASE_NOT_HELD", 1, 1],
  ["post-observe-stop", "settle", "LANE_STOPPED", 1, 1],
  ["post-settle-head", "readback", "CONTEXT_MISMATCH", 1, 2],
  ["post-settle-release", "readback", "LEASE_NOT_HELD", 1, 2],
])(
  "ci-observe withholds handback after %s",
  async (fault, stage, code, operations, revision) => {
    const f = setup();
    const out = await f.run(fault);
    refused(out, stage, code, "reconcile-pending");
    expect(out.data("injected")).toEqual([fault.split("-").at(-1)]);
    expect(out.data("pr.state")).toHaveLength(operations);
    expect(writes(out)).toHaveLength(revision);
    expect(f.show().evidence).toMatchObject({
      revision,
      value: { phase: revision === 1 ? "reserved" : "settled", reservation: 1 },
    });
  },
);

test.each([
  ["lost-reserve", "reserve", 1],
  ["missing-reserve", "pre-effect", 1],
  ["altered-reserve", "pre-effect", 1],
  ["lost-settle", "settle", 2],
  ["altered-settle", "readback", 2],
  ["missing-settle", "readback", 2],
])(
  "ci-observe preserves committed state on %s",
  async (fault, stage, revision) => {
    const f = setup();
    const out = await f.run(fault);
    refused(out, stage, "EVIDENCE_UNCERTAIN", "reconcile-pending");
    expect(out.data("pr.state")).toHaveLength(revision - 1);
    expect(writes(out)).toHaveLength(revision);
    expect(out.data("committed").at(-1)).toBe(revision);
    expect(f.show().evidence).toMatchObject({
      revision,
      value: { reservation: 1, actions: 1 },
    });
  },
);

test.each(["close-null", "malformed", "result-head"])(
  "ci-observe leaves a pending record for %s observation",
  async (fault) => {
    const f = setup();
    const out = await f.run(fault);
    refused(out, "observe", "OBSERVATION_INVALID", "reconcile-pending");
    expect(out.result.reservation).toBe(1);
    if (fault === "close-null")
      expect(out.stderr).toContain("ci-observe runtime cleanup failed");
    expect(out.data("pr.state")).toHaveLength(1);
    expect(writes(out)).toHaveLength(1);
    expect(f.show().evidence).toMatchObject({
      revision: 1,
      value: { phase: "reserved" },
    });
  },
);

test("ci-observe does not retry a lost CAS race on a positive revision", async () => {
  const f = setup();
  f.seed("ci-observe", "observed");
  const out = await f.run("race");
  refused(out, "reserve", "REVISION_CONFLICT");
  expect(out.data("opponent")).toMatchObject([
    { status: "ci-observed", revision: 4 },
  ]);
  expect(writes(out).map((input) => input.expectRevision)).toEqual([2, 2, 3]);
  expect(out.data("pr.state")).toHaveLength(1);
  expect(f.show().evidence).toMatchObject({
    revision: 4,
    value: { actions: 2, reservation: 2, phase: "settled" },
  });
});
