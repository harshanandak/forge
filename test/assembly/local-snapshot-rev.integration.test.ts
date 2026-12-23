import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SNAPSHOT_REV_PATTERN,
  computeSnapshotRev,
} from "../../src/contract/snapshot-rev.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { loadEntry, memoryState } from "../blocks/memory/lib.ts";

setDefaultTimeout(30_000);

const found = Bun.which("node");
if (!found) throw new Error("Node runtime required");
const node: string = found;
const bin = resolve("dist/bin/forge.js");
const actor = { kind: "human" as const, id: "snap-user" };
const NS = "forge/memory";
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

type Envelope = {
  ok: boolean;
  op: string;
  result?: Record<string, unknown>;
  error?: {
    code: string;
    message?: string;
    retry?: string;
    observed?: Record<string, unknown>;
    repair?: string;
  };
};

function makeWorkspace(name = "proj-a") {
  const root = mkdtempSync(join(tmpdir(), "forge-snap-"));
  const device = mkdtempSync(join(tmpdir(), "forge-snap-dev-"));
  const projectId = randomUUID();
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    [
      "schemaVersion: forge.config/1",
      "blocks:",
      "  work:",
      "    source:",
      "      builtin: forge/work",
      "    config:",
      "      idPrefix: sn",
      "  memory:",
      "    source:",
      "      builtin: forge/memory",
      "    config:",
      "      decisions:",
      "        idPattern: D-NNN",
      "      approval:",
      "        adopt: agent",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, ".forge", "project.json"),
    JSON.stringify({ schema: 1, id: projectId, name }),
  );
  writeFileSync(join(root, "gitconfig"), "");
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)),
    ),
    FORGE_DEVICE_ROOT: device,
    FORGE_DEVICE_ID: "snap-test",
    FORGE_SESSION: "snap-test",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  };
  const cli = (argv: readonly string[]) => {
    const res = spawnSync(node, [bin, ...argv], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
    expect(res.error).toBeUndefined();
    return {
      exitCode: res.status ?? 1,
      envelope: JSON.parse(res.stdout) as Envelope,
    };
  };
  const preflightRev = () => {
    const res = cli(["preflight", "--json"]);
    expect(res.exitCode).toBe(0);
    return res.envelope.result!.snapshot_rev as string;
  };
  const adopt = (id: string, extra: Record<string, unknown> = {}) =>
    cli([
      "decision",
      "adopt",
      "--input",
      JSON.stringify({
        id,
        approval: { by: "agent", reason: "approved" },
        ...extra,
      }),
    ]);
  const cleanup = () => {
    rmSync(root, { recursive: true, force: true });
    rmSync(device, { recursive: true, force: true });
  };
  return { root, device, projectId, name, cli, preflightRev, adopt, cleanup };
}

async function openMemoryOwner() {
  const dir = mkdtempSync(join(tmpdir(), "forge-snap-db-"));
  const opened = await createSqliteStore(dir).open({
    path: join(dir, "state.sqlite"),
    readOnly: false,
    initializing: true,
  });
  if (!opened.ok) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(opened.unavailable.reason);
  }
  const owner = new StateOwner(opened.handle.value, {
    now: () => 1_700_000_000_000,
  });
  owner.initialize();
  return {
    owner,
    close: async () => {
      await opened.handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("decision adopted between parse and commit refuses inside transaction with no partial mutation or receipt", async () => {
  const { owner, close } = await openMemoryOwner();
  try {
    const incarnation = "inc-1";
    const rev0 = computeSnapshotRev(incarnation, "local", [], sha256);
    owner.put(
      NS,
      "decision/000000001",
      {
        id: "D-001",
        number: 1,
        title: "First",
        text: "Body",
        status: "adopted",
      },
      actor,
      { expectRevision: 0 },
    );
    let failure: ForgeFailure | undefined;
    try {
      owner.putMany(
        NS,
        [
          {
            key: "meta/decision-counter",
            value: { last: 2 },
            expectRevision: 0,
          },
          {
            key: "decision/000000002",
            value: {
              id: "D-002",
              number: 2,
              title: "Stale",
              text: "Body",
              status: "proposed",
            },
            expectRevision: 0,
          },
        ],
        actor,
        {
          receipt: {
            id: "intent-stale",
            input: { n: 2 },
            key: "decision/000000002",
          },
          guard: () => {
            const active = owner
              .list(NS, "decision/")
              .filter(
                (r) => (r.value as { status?: string }).status === "adopted",
              )
              .map((r) => ({
                id: (r.value as { id: string }).id,
                revision: r.revision,
              }));
            const current = computeSnapshotRev(
              incarnation,
              "local",
              active,
              sha256,
            );
            if (current !== rev0) {
              throw new ForgeFailure({
                code: "STALE_SNAPSHOT",
                message: `Project snapshot changed (${current})`,
                retry: "reconcile_first",
                observed: {
                  snapshot_rev: current,
                  active_decision_ids: active.map((d) => d.id),
                },
                repair:
                  "Run forge preflight again, then retry with the new snapshot_rev.",
              });
            }
          },
        },
      );
    } catch (err) {
      failure = err as ForgeFailure;
    }
    expect(failure?.error.code).toBe("STALE_SNAPSHOT");
    expect(failure?.error.repair).toContain("forge preflight");
    expect(owner.get(NS, "meta/decision-counter")).toBeUndefined();
    expect(owner.get(NS, "decision/000000002")).toBeUndefined();
    expect(
      owner.priorNumbered(NS, "decision/", actor, {
        id: "intent-stale",
        input: { n: 2 },
      }),
    ).toBeUndefined();
  } finally {
    await close();
  }
});

test("unchanged retry of an accepted decision write returns earlier success after decisions change", () => {
  const ws = makeWorkspace("retry-proj");
  try {
    const rev1 = ws.preflightRev();
    const input = {
      intent_id: "intent-replay-1",
      title: "Initial choice",
      text: "Use strict check",
      snapshot_rev: rev1,
    };
    const first = ws.cli([
      "decision",
      "propose",
      "--input",
      JSON.stringify(input),
    ]);
    expect(first.exitCode).toBe(0);
    const createdId = first.envelope.result!.id as string;
    expect(ws.adopt(createdId).exitCode).toBe(0);
    const rev2 = ws.preflightRev();
    expect(rev2).not.toBe(rev1);
    const retry = ws.cli([
      "decision",
      "propose",
      "--input",
      JSON.stringify(input),
    ]);
    expect(retry.exitCode).toBe(0);
    expect(retry.envelope.result!.id).toBe(createdId);
  } finally {
    ws.cleanup();
  }
});

test("snapshot_rev from another project is refused without disclosing either project", () => {
  const projA = makeWorkspace("alpha-secret");
  const projB = makeWorkspace("beta-secret");
  try {
    const propA = projA.cli([
      "decision",
      "propose",
      "--input",
      JSON.stringify({ title: "Alpha rule", text: "Only in A" }),
    ]);
    expect(propA.exitCode).toBe(0);
    expect(projA.adopt(propA.envelope.result!.id as string).exitCode).toBe(0);
    const revA = projA.preflightRev();
    const refused = projB.cli([
      "decision",
      "propose",
      "--input",
      JSON.stringify({
        title: "Cross-project write",
        text: "Should refuse",
        snapshot_rev: revA,
      }),
    ]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.envelope.error?.code).toBe("STALE_SNAPSHOT");
    expect(refused.envelope.error?.retry).toBe("reconcile_first");
    expect(
      (refused.envelope.error as { expected?: string } | undefined)?.expected,
    ).toBe(revA);
    const text = JSON.stringify(refused.envelope.error);
    expect(text).not.toContain("alpha-secret");
    expect(text).not.toContain("beta-secret");
    expect(text).not.toContain(projA.projectId);
    expect(text).not.toContain(projB.projectId);
    expect(text).not.toContain("D-001");
  } finally {
    projA.cleanup();
    projB.cleanup();
  }
});

test("omitting snapshot_rev behaves identically after decisions change", () => {
  const ws = makeWorkspace("omit-proj");
  try {
    const first = ws.cli([
      "decision",
      "propose",
      "--input",
      JSON.stringify({ title: "One", text: "First" }),
    ]);
    expect(first.exitCode).toBe(0);
    expect(ws.adopt(first.envelope.result!.id as string).exitCode).toBe(0);
    const second = ws.cli([
      "decision",
      "propose",
      "--input",
      JSON.stringify({ title: "Two", text: "Second" }),
    ]);
    expect(second.exitCode).toBe(0);
    expect(second.envelope.result!.status).toBe("proposed");
  } finally {
    ws.cleanup();
  }
});

test("unsupported built-in write paths refuse snapshot_rev via CLI schema check", () => {
  const ws = makeWorkspace("unsupported-proj");
  try {
    const rev = `sha256:${"a".repeat(64)}`;
    expect(SNAPSHOT_REV_PATTERN.test(rev)).toBe(true);
    const memoryCli = ws.cli([
      "memory",
      "add",
      "--input",
      JSON.stringify({ text: "x", snapshot_rev: rev }),
    ]);
    expect(memoryCli.exitCode).not.toBe(0);
    expect(memoryCli.envelope.error?.code).toBe("INPUT_INVALID");
    expect(memoryCli.envelope.error?.message).toContain(
      "input contains an unknown property",
    );
    const issueCli = ws.cli([
      "issue",
      "create",
      "--input",
      JSON.stringify({ title: "x", snapshot_rev: rev }),
    ]);
    expect(issueCli.exitCode).not.toBe(0);
    expect(issueCli.envelope.error?.code).toBe("INPUT_INVALID");
    expect(issueCli.envelope.error?.message).toContain(
      'Unknown field "snapshot_rev"',
    );
    const malformed = ws.cli([
      "decision",
      "propose",
      "--input",
      JSON.stringify({ title: "x", text: "y", snapshot_rev: "bad-token" }),
    ]);
    expect(malformed.exitCode).not.toBe(0);
    expect(malformed.envelope.error?.code).toBe("INPUT_INVALID");
    expect(malformed.envelope.error?.message).toContain(
      "snapshot_rev must match ^sha256:[0-9a-f]{64}$",
    );
  } finally {
    ws.cleanup();
  }
});

test("valid current snapshot_rev is accepted on adopt and supersede via CLI", () => {
  const ws = makeWorkspace("valid-cli-proj");
  try {
    const proposed = ws.cli([
      "decision",
      "propose",
      "--input",
      JSON.stringify({ title: "First", text: "One" }),
    ]);
    expect(proposed.exitCode).toBe(0);
    const id1 = proposed.envelope.result!.id as string;
    const revBeforeAdopt = ws.preflightRev();
    const adopted = ws.adopt(id1, { snapshot_rev: revBeforeAdopt });
    expect(adopted.exitCode).toBe(0);
    expect(adopted.envelope.result!.status).toBe("adopted");
    const revBeforeSupersede = ws.preflightRev();
    expect(revBeforeSupersede).not.toBe(revBeforeAdopt);
    const superseded = ws.cli([
      "decision",
      "supersede",
      "--input",
      JSON.stringify({
        id: id1,
        expectRevision: adopted.envelope.result!.revision,
        title: "Second",
        text: "Two",
        approval: { by: "agent", reason: "approved" },
        snapshot_rev: revBeforeSupersede,
      }),
    ]);
    expect(superseded.exitCode).toBe(0);
    expect(superseded.envelope.result!.status).toBe("superseded");
  } finally {
    ws.cleanup();
  }
});

test("lease, expectRevision and approval checks stay unchanged ahead of snapshot_rev", async () => {
  const ws = makeWorkspace("order-proj");
  try {
    const rev0 = ws.preflightRev();
    const p1 = ws.cli([
      "decision",
      "propose",
      "--input",
      JSON.stringify({ title: "One", text: "First" }),
    ]);
    expect(p1.exitCode).toBe(0);
    const id1 = p1.envelope.result!.id as string;
    const noApproval = ws.cli([
      "decision",
      "adopt",
      "--input",
      JSON.stringify({ id: id1, snapshot_rev: `sha256:${"0".repeat(64)}` }),
    ]);
    expect(noApproval.envelope.error?.code).toBe("HUMAN_REQUIRED");
    const staleRev = ws.cli([
      "decision",
      "adopt",
      "--input",
      JSON.stringify({
        id: id1,
        expectRevision: 99,
        approval: { by: "agent", reason: "approved" },
        snapshot_rev: rev0,
      }),
    ]);
    expect(staleRev.envelope.error?.code).toBe("REVISION_CONFLICT");
  } finally {
    ws.cleanup();
  }
  const { owner, close } = await openMemoryOwner();
  try {
    let guardCalled = false;
    expect(() =>
      owner.put(
        NS,
        "decision/000000001",
        {
          id: "D-001",
          number: 1,
          title: "Fenced",
          text: "Body",
          status: "proposed",
        },
        actor,
        {
          expectRevision: 0,
          fence: {
            subject: "decision/000000001",
            holder: {
              actor,
              session: { id: "s1", harness: "cli", agent: "t", device: "d" },
            },
            generation: 1,
          },
          guard: () => {
            guardCalled = true;
            throw new ForgeFailure({
              code: "STALE_SNAPSHOT",
              message: "stale",
              retry: "reconcile_first",
            });
          },
        },
      ),
    ).toThrow(/lease/i);
    expect(guardCalled).toBe(false);
  } finally {
    await close();
  }
});

test("decision handlers stay synchronous when snapshot_rev is omitted", () => {
  const entry = loadEntry("memory") as Record<
    string,
    (args: {
      input: Record<string, unknown>;
      config: Record<string, unknown>;
      services: Record<string, unknown>;
    }) => unknown
  >;
  const state = memoryState();
  const services = {
    state,
    crypto: { randomUUID: () => randomUUID(), sha256 },
    levels: {
      caller: "agent" as const,
      inProject: true,
      project: () => Promise.reject(new Error("levels should not be called")),
      peer: () => Promise.reject(new Error("peer should not be called")),
    },
  };
  const proposed = entry["decision.propose"]!({
    input: { title: "Sync", text: "Plain return" },
    config: { decisions: { idPattern: "D-NNN" }, approval: { adopt: "agent" } },
    services,
  }) as { id: string; revision: number };
  expect(proposed instanceof Promise).toBe(false);
  expect(proposed.id).toBe("D-001");
  const adopted = entry["decision.adopt"]!({
    input: { id: proposed.id, approval: { by: "agent", reason: "ok" } },
    config: { decisions: { idPattern: "D-NNN" }, approval: { adopt: "agent" } },
    services,
  }) as { status: string; revision: number };
  expect(adopted instanceof Promise).toBe(false);
  expect(adopted.status).toBe("adopted");
  const superseded = entry["decision.supersede"]!({
    input: {
      id: proposed.id,
      expectRevision: adopted.revision,
      title: "Sync 2",
      text: "Plain return 2",
      approval: { by: "agent", reason: "ok" },
    },
    config: { decisions: { idPattern: "D-NNN" }, approval: { adopt: "agent" } },
    services,
  }) as { status: string };
  expect(superseded instanceof Promise).toBe(false);
  expect(superseded.status).toBe("superseded");
});
