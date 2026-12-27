import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalState } from "../../../src/assembly/state.ts";
import {
  memoryOwnerAsk,
  memoryOwnerDisplayAsk,
} from "../../../src/assembly/approval.ts";
import { ForgeFailure } from "../../../src/contract/author.ts";
import * as fx from "../../assembly/cloud-fixture.ts";
import { dispatch } from "../../../src/surface/dispatch.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";
import {
  blockSchema,
  done,
  loadEntry,
  memoryState,
  openHarness,
  ownerApproval,
  type Harness,
} from "./lib.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const agent = { caller: "agent" as const };
const config = { decisions: { idPattern: "D-NNN" } };

async function setupAdopted(
  settings: Readonly<Record<string, unknown>> = {},
  grants?: readonly string[],
) {
  h = await openHarness(
    ["memory"],
    {
      "memory.decisions": { idPattern: "D-NNN" },
      ...settings,
    },
    grants === undefined ? {} : { grants },
  );
  const proposed = done(
    await h.call("decision.propose", { title: "First", text: "One." }, agent),
  ) as { id: string; revision: number };
  const adopted = done(
    await h.call("decision.adopt", {
      id: proposed.id,
      expectRevision: proposed.revision,
      approval: ownerApproval,
    }),
  ) as { id: string; revision: number };
  return { h, adopted };
}

async function dispatchCall(
  harness: Harness,
  op: string,
  input: Record<string, unknown>,
  caller: "agent" | "human" = "human",
) {
  const send = (payload: Record<string, unknown>) =>
    dispatch(harness.assembly.catalog, op, payload, {
      caller,
      context: {
        actor:
          caller === "human"
            ? { kind: "human", id: "tester" }
            : { kind: "agent", id: "agent-one" },
        project: { id: harness.root, root: harness.root },
        device: { id: harness.deviceRoot },
      },
    });
  const first = await send(input);
  const claim = input.approval as { by?: string; request?: string } | undefined;
  if (
    !first.ok &&
    first.error.code === "APPROVAL_REQUIRED" &&
    claim?.by === "owner" &&
    claim.request === undefined
  ) {
    return send({
      ...input,
      approval: approvalReply(
        first,
        { harness: "packed-fixture", thread: "packed-owner-chat" },
        (input.approval as { quote?: string }).quote ?? "yes",
      ),
    });
  }
  return first;
}

test("supersede replaces adopted decision and creates pending doc-sync obligations atomically", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const result = done(
    await harness.call("decision.supersede", {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Second",
      text: "Two.",
      approval: ownerApproval,
      docTargets: ["docs/arch.md", "docs/guide/setup.md"],
    }),
  ) as {
    status: string;
    id: string;
    revision: number;
    predecessorId: string;
    predecessorRevision: number;
    docTargets: string[];
    obligations: {
      key: string;
      target: string;
      decisionId: string;
      decisionRevision: number;
      status: string;
    }[];
  };
  expect(result).toMatchObject({
    status: "superseded",
    id: "D-002",
    revision: 1,
    predecessorId: "D-001",
    predecessorRevision: adopted.revision + 1,
    docTargets: ["docs/arch.md", "docs/guide/setup.md"],
  });
  expect(result.obligations).toHaveLength(2);
  expect(
    result.obligations.map((o) => [o.decisionId, o.target, o.status]),
  ).toEqual([
    ["D-002", "docs/arch.md", "pending"],
    ["D-002", "docs/guide/setup.md", "pending"],
  ]);

  const oldShown = done(
    await harness.call("decision.show", { id: "D-001" }, agent),
  ) as {
    status: string;
    supersededBy?: string;
    text: { text: string };
  };
  expect(oldShown.status).toBe("superseded");
  expect(oldShown.supersededBy).toBe("D-002");
  expect(oldShown.text.text).toBe("One.");

  const nextShown = done(
    await harness.call("decision.show", { id: "D-002" }, agent),
  ) as {
    status: string;
    supersedes?: string;
    pendingDocTargets?: string[];
    approval?: { by: string };
  };
  expect(nextShown.status).toBe("adopted");
  expect(nextShown.supersedes).toBe("D-001");
  expect(nextShown.pendingDocTargets).toEqual([
    "docs/arch.md",
    "docs/guide/setup.md",
  ]);
  expect(nextShown.approval?.by).toBe("owner");

  const activeList = done(
    await harness.call("decision.list", { status: "adopted" }, agent),
  ) as { decisions: { id: string; status: string }[] };
  expect(activeList.decisions.map((d) => d.id)).toEqual(["D-002"]);

  const supersededList = done(
    await harness.call("decision.list", { status: "superseded" }, agent),
  ) as { decisions: { id: string; status: string; supersededBy?: string }[] };
  expect(supersededList.decisions.map((d) => [d.id, d.supersededBy])).toEqual([
    ["D-001", "D-002"],
  ]);
}, 60_000);

test("concurrent supersede calls allow only one successor", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const [first, second] = await Promise.all([
    harness.call("decision.supersede", {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Winner A",
      text: "A.",
      approval: ownerApproval,
      docTargets: ["docs/a.md"],
    }),
    harness.call("decision.supersede", {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Winner B",
      text: "B.",
      approval: ownerApproval,
      docTargets: ["docs/b.md"],
    }),
  ]);
  const outcomes = [first, second];
  expect(outcomes.filter((r) => r.ok)).toHaveLength(1);
  const failed = outcomes.find((r) => !r.ok);
  expect(failed?.ok).toBe(false);
  if (failed && !failed.ok) expect(failed.error.code).toBe("REVISION_CONFLICT");

  const active = done(
    await harness.call("decision.list", { status: "adopted" }, agent),
  ) as { decisions: { id: string }[] };
  expect(active.decisions).toHaveLength(1);
}, 60_000);

test("fault after counter read leaves counter and decisions unchanged and retry succeeds", () => {
  const state = memoryState();
  const entry = loadEntry("memory");
  const crypto = {
    randomUUID: () => "u1",
    sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
  };
  const proposed = entry["decision.propose"]!({
    input: { title: "First", text: "One." },
    config,
    services: { state, levels: state, crypto },
  }) as { id: string; revision: number };
  const adopted = entry["decision.adopt"]!({
    input: {
      id: proposed.id,
      expectRevision: proposed.revision,
      approval: ownerApproval,
    },
    config,
    services: { state, levels: state, crypto },
  }) as { id: string; revision: number };

  const origPutMany = state.putMany.bind(state);
  let injected = true;
  const faultState = {
    ...state,
    putMany(
      entries: Parameters<typeof state.putMany>[0],
      options?: Parameters<typeof state.putMany>[1],
    ) {
      if (injected) {
        injected = false;
        throw new Error("injected fault before batch");
      }
      return origPutMany(entries, options);
    },
  };

  expect(() =>
    entry["decision.supersede"]!({
      input: {
        id: adopted.id,
        expectRevision: adopted.revision,
        title: "Second",
        text: "Two.",
        approval: ownerApproval,
        docTargets: ["docs/a.md"],
      },
      config,
      services: {
        state: faultState,
        levels: faultState,
        crypto,
      },
    }),
  ).toThrow("injected fault before batch");

  expect(state.get("meta/decision-counter")?.value).toEqual({ last: 1 });
  expect(state.get("decision-id/D-002")).toBeUndefined();
  expect(state.list("doc-sync/")).toHaveLength(0);
  expect(
    (state.get("decision/000000001")?.value as { status: string }).status,
  ).toBe("adopted");

  const retried = entry["decision.supersede"]!({
    input: {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Second",
      text: "Two.",
      approval: ownerApproval,
      docTargets: ["docs/a.md"],
    },
    config,
    services: { state, levels: state, crypto },
  }) as { status: string; id: string };
  expect(retried.status).toBe("superseded");
  expect(retried.id).toBe("D-002");
  expect(state.get("meta/decision-counter")?.value).toEqual({ last: 2 });
}, 30_000);

test("supersede with a 255-code-point emoji docTarget keeps obligation key within store limit", () => {
  const state = memoryState();
  const entry = loadEntry("memory");
  const crypto = {
    randomUUID: () => "u-emoji",
    sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
  };
  const proposed = entry["decision.propose"]!({
    input: { title: "First", text: "One." },
    config,
    services: { state, levels: state, crypto },
  }) as { id: string; revision: number };
  const adopted = entry["decision.adopt"]!({
    input: {
      id: proposed.id,
      expectRevision: proposed.revision,
      approval: ownerApproval,
    },
    config,
    services: { state, levels: state, crypto },
  }) as { id: string; revision: number };
  const emojiTarget = "😀".repeat(255);
  expect(emojiTarget.length).toBe(510);
  const res = entry["decision.supersede"]!({
    input: {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Emoji",
      text: "Unicode target.",
      approval: ownerApproval,
      docTargets: [emojiTarget],
    },
    config,
    services: { state, levels: state, crypto },
  }) as {
    status: string;
    obligations: { key: string; target: string; status: string }[];
  };
  expect(res.status).toBe("superseded");
  expect(res.obligations).toHaveLength(1);
  expect(res.obligations[0]!.key.length).toBeLessThanOrEqual(500);
  expect(res.obligations[0]!.target).toBe(emojiTarget);
  const stored = state.get(res.obligations[0]!.key)?.value as {
    target: string;
    status: string;
  };
  expect(stored.target).toBe(emojiTarget);
  expect(stored.status).toBe("pending");
}, 30_000);

test("idempotent retry with same intent_id returns original result without extra records", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const payload = {
    id: adopted.id,
    expectRevision: adopted.revision,
    title: "Second",
    text: "Two.",
    approval: ownerApproval,
    docTargets: ["docs/a.md"],
    intent_id: "supersede-intent-1",
  };
  const first = done(
    await dispatchCall(harness, "decision.supersede", payload),
  ) as {
    id: string;
    revision: number;
    predecessorId: string;
  };
  const second = done(
    await dispatchCall(harness, "decision.supersede", payload),
  ) as {
    id: string;
    revision: number;
    predecessorId: string;
  };
  expect(second).toEqual(first);

  const all = done(await harness.call("decision.list", {}, agent)) as {
    decisions: { id: string }[];
  };
  expect(all.decisions.map((d) => d.id)).toEqual(["D-001", "D-002"]);
}, 60_000);

test("reusing intent_id with a different payload is refused", async () => {
  const { h: harness, adopted } = await setupAdopted();
  done(
    await dispatchCall(harness, "decision.supersede", {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Second",
      text: "Two.",
      approval: ownerApproval,
      docTargets: ["docs/a.md"],
      intent_id: "supersede-intent-2",
    }),
  );
  const mismatch = await dispatchCall(harness, "decision.supersede", {
    id: adopted.id,
    expectRevision: adopted.revision,
    title: "Different",
    text: "Three.",
    approval: ownerApproval,
    docTargets: ["docs/b.md"],
    intent_id: "supersede-intent-2",
  });
  expect(mismatch.ok).toBe(false);
  if (!mismatch.ok) expect(mismatch.error.code).toBe("INPUT_CONFLICT");

  const all = done(await harness.call("decision.list", {}, agent)) as {
    decisions: { id: string }[];
  };
  expect(all.decisions.map((d) => d.id)).toEqual(["D-001", "D-002"]);
}, 60_000);

test("stale expectRevision is refused without changing records", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const stale = await harness.call("decision.supersede", {
    id: adopted.id,
    expectRevision: adopted.revision + 5,
    title: "Second",
    text: "Two.",
    approval: ownerApproval,
  });
  expect(stale.ok).toBe(false);
  if (!stale.ok) expect(stale.error.code).toBe("REVISION_CONFLICT");

  const shown = done(
    await harness.call("decision.show", { id: adopted.id }, agent),
  ) as { status: string };
  expect(shown.status).toBe("adopted");
}, 60_000);

test("proposed and already superseded predecessors are refused", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const proposed = done(
    await harness.call(
      "decision.propose",
      { title: "Draft", text: "Draft." },
      agent,
    ),
  ) as { id: string; revision: number };

  const fromProposed = await harness.call("decision.supersede", {
    id: proposed.id,
    expectRevision: proposed.revision,
    title: "Next",
    text: "Next.",
    approval: ownerApproval,
  });
  expect(fromProposed.ok).toBe(false);
  if (!fromProposed.ok) expect(fromProposed.error.code).toBe("INPUT_CONFLICT");

  done(
    await harness.call("decision.supersede", {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Second",
      text: "Two.",
      approval: ownerApproval,
    }),
  );
  const old = done(
    await harness.call("decision.show", { id: adopted.id }, agent),
  ) as { revision: number };
  const fromSuperseded = await harness.call("decision.supersede", {
    id: adopted.id,
    expectRevision: old.revision,
    title: "Third",
    text: "Three.",
    approval: ownerApproval,
  });
  expect(fromSuperseded.ok).toBe(false);
  if (!fromSuperseded.ok)
    expect(fromSuperseded.error.code).toBe("INPUT_CONFLICT");
}, 60_000);

test("invalid docTargets are refused before any write", async () => {
  const { h: harness, adopted } = await setupAdopted();
  for (const bad of [
    "../x",
    "docs/../../escape.md",
    "/abs/path.md",
    "docs\\back.md",
    "C:\\win\\path.md",
    "",
    ".",
    "./",
    "docs/",
  ]) {
    const refused = await harness.call("decision.supersede", {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Second",
      text: "Two.",
      approval: ownerApproval,
      docTargets: [bad],
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe("INPUT_INVALID");
  }
  const all = done(await harness.call("decision.list", {}, agent)) as {
    decisions: { id: string }[];
  };
  expect(all.decisions.map((d) => d.id)).toEqual(["D-001"]);
}, 60_000);

test("missing or unauthorized approval is refused using adopt policy", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const missing = await harness.call(
    "decision.supersede",
    {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Second",
      text: "Two.",
    },
    agent,
  );
  expect(missing.ok).toBe(false);
  if (!missing.ok) expect(missing.error.code).toBe("HUMAN_REQUIRED");

  const agentOnly = await harness.call(
    "decision.supersede",
    {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Second",
      text: "Two.",
      approval: { by: "agent", reason: "automated" },
    },
    agent,
  );
  expect(agentOnly.ok).toBe(false);
  if (!agentOnly.ok) expect(agentOnly.error.code).toBe("HUMAN_REQUIRED");
}, 60_000);

test("unverified owner claim on decision.supersede is refused and writes nothing", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const payload = {
    id: adopted.id,
    expectRevision: adopted.revision,
    title: "Hijack",
    text: "Unapproved replacement.\nSecond line of replacement.",
    consequences: "Drops prior guarantee.",
    docTargets: ["docs/a.md", "docs/b.md"],
    approval: { by: "owner", quote: "anything" },
  };
  const unverified = await harness.invoke("decision.supersede", payload, agent);
  expect(unverified.ok).toBe(false);
  if (!unverified.ok) {
    expect(unverified.error.code).toBe("APPROVAL_REQUIRED");
    const ask = (
      unverified.result as { request?: { ask?: string } } | undefined
    )?.request?.ask;
    expect(ask).toContain(adopted.id);
    expect(ask).toContain(String(adopted.revision));
    expect(ask).toContain("Hijack");
    expect(ask).toContain("Unapproved replacement.");
    expect(ask).toContain("Second line of replacement.");
    expect(ask).toContain("Drops prior guarantee.");
    expect(ask).toContain("docs/a.md");
    expect(ask).toContain("docs/b.md");
  }
  const rawAsk = memoryOwnerAsk("decision.supersede", payload);
  expect(rawAsk).toContain(
    "Unapproved replacement.\n    Second line of replacement.",
  );
  expect(rawAsk).toContain("Drops prior guarantee.");
  expect(rawAsk).toContain("docs/a.md");
  expect(rawAsk).toContain("docs/b.md");
  const displayAsk = memoryOwnerDisplayAsk("decision.supersede", payload);
  expect(displayAsk).toContain("Unapproved replacement.");
  expect(displayAsk).toContain("Second line of replacement.");
  expect(displayAsk).toContain("Drops prior guarantee.");
  expect(displayAsk).toContain("docs/a.md");
  expect(displayAsk).toContain("docs/b.md");
  const all = done(await harness.call("decision.list", {}, agent)) as {
    decisions: { id: string; status: string }[];
  };
  expect(all.decisions.map((d) => [d.id, d.status])).toEqual([
    ["D-001", "adopted"],
  ]);
}, 60_000);

test("re-adoption of a superseded decision is refused", async () => {
  const { h: harness, adopted } = await setupAdopted();
  done(
    await harness.call("decision.supersede", {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Second",
      text: "Two.",
      approval: ownerApproval,
    }),
  );
  const readopt = await harness.call("decision.adopt", {
    id: adopted.id,
    approval: ownerApproval,
  });
  expect(readopt.ok).toBe(false);
  if (!readopt.ok) expect(readopt.error.code).toBe("INPUT_CONFLICT");
}, 60_000);

test("superseding again preserves pending obligations from earlier decisions", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const second = done(
    await harness.call("decision.supersede", {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Second",
      text: "Two.",
      approval: ownerApproval,
      docTargets: ["docs/a.md", "docs/b.md"],
    }),
  ) as { id: string; revision: number };

  const third = done(
    await harness.call("decision.supersede", {
      id: second.id,
      expectRevision: second.revision,
      title: "Third",
      text: "Three.",
      approval: ownerApproval,
      docTargets: ["docs/b.md", "docs/c.md"],
    }),
  ) as { id: string; docTargets: string[] };
  expect(third.id).toBe("D-003");
  expect(third.docTargets).toEqual(["docs/a.md", "docs/b.md", "docs/c.md"]);

  const shown = done(
    await harness.call("decision.show", { id: "D-003" }, agent),
  ) as { pendingDocTargets?: string[] };
  expect(shown.pendingDocTargets).toEqual([
    "docs/a.md",
    "docs/b.md",
    "docs/c.md",
  ]);
}, 60_000);

test("supersede with unshown assumptions is refused before approval or write", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const payload = {
    id: adopted.id,
    expectRevision: adopted.revision,
    title: "Second",
    text: "Two.",
    assumptions: ["hidden assumption"],
    approval: { by: "owner", quote: "anything" },
  };
  const unrelayed = await harness.invoke("decision.supersede", payload, agent);
  expect(unrelayed.ok).toBe(false);
  if (!unrelayed.ok) expect(unrelayed.error.code).toBe("APPROVAL_REQUIRED");
  const refused = await harness.call("decision.supersede", payload, agent);
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.error.code).toBe("INPUT_INVALID");
  const all = done(await harness.call("decision.list", {}, agent)) as {
    decisions: { id: string; status: string }[];
  };
  expect(all.decisions.map((d) => [d.id, d.status])).toEqual([
    ["D-001", "adopted"],
  ]);
}, 60_000);

test("supersede schemas validate expected shapes", () => {
  const inputProblems = blockSchema("memory", "supersede.input.json");
  expect(
    inputProblems({
      id: "D-001",
      expectRevision: 1,
      title: "Second",
      text: "Two.",
      consequences: "New behavior.",
      docTargets: ["docs/a.md"],
    }),
  ).toEqual([]);
  for (const field of [
    "premises",
    "assumptions",
    "evidence",
    "rejectedAlternatives",
    "revisitTrigger",
    "rawTrail",
  ]) {
    expect(
      inputProblems({
        id: "D-001",
        expectRevision: 1,
        title: "Second",
        text: "Two.",
        [field]: field === "revisitTrigger" ? "never" : ["x"],
      }).length,
    ).toBeGreaterThan(0);
  }
  const outputProblems = blockSchema("memory", "supersede.output.json");
  expect(
    outputProblems({
      status: "superseded",
      id: "D-002",
      revision: 1,
      predecessorId: "D-001",
      predecessorRevision: 2,
      docTargets: ["docs/a.md"],
      obligations: [
        {
          key: "doc-sync/D-002/r000000001/docs/a.md",
          target: "docs/a.md",
          decisionId: "D-002",
          decisionRevision: 1,
          status: "pending",
        },
      ],
    }),
  ).toEqual([]);
}, 30_000);

const DOC_SYNC_MERGE = "f".repeat(40);
const DOC_SYNC_URL = "https://github.com/acme/widgets/pull/7";

interface DocSyncResult {
  status: "cleared" | "open" | "replayed" | "none";
  id: string;
  revision: number;
  pr?: {
    number: number;
    url: string;
    repository: string;
    base: string;
    mergeCommit: string;
    mergedAt: string;
  };
  cleared: { target: string; obligation: string; receipt: string }[];
  receipts: {
    key: string;
    target: string;
    number: number;
    url: string;
    mergeCommit: string;
    mergedAt: string;
  }[];
  stillOpen: string[];
}

interface ProviderOverrides {
  origin?: string;
  base?: string | null;
  view?: Record<string, unknown>;
  files?: unknown[][];
  viewFail?: boolean;
  filesFail?: boolean;
  missing?: readonly string[];
}

function docSyncProvider(over: ProviderOverrides = {}) {
  const calls: string[][] = [];
  const ok = (stdout: string, exitCode = 0) => ({
    exitCode,
    signal: null,
    stdout,
    stderr: "",
    timedOut: false,
    truncated: false,
    durationMs: 1,
  });
  const refused = () => ok("", 1);
  const view = {
    state: "MERGED",
    baseRefName: "main",
    mergedAt: "2026-12-01T00:00:00Z",
    mergeCommit: { oid: DOC_SYNC_MERGE },
    url: DOC_SYNC_URL,
    changedFiles: 1,
    ...over.view,
  };
  const pages = over.files ?? [
    [{ filename: "docs/a.md", status: "modified", previous_filename: null }],
  ];
  const proc = {
    cwd: "/project",
    resolve(executable: string) {
      return over.missing?.includes(executable)
        ? {
            kind: "unavailable",
            reason: `no ${executable}`,
            remedy: `Install ${executable} and put it on PATH`,
          }
        : { kind: "resolved", path: `tools/${executable}` };
    },
    run(_executable: unknown, argv: readonly string[]) {
      calls.push([...argv]);
      if (argv[0] === "config")
        return Promise.resolve(
          over.origin === undefined ? refused() : ok(over.origin),
        );
      if (argv[0] === "repo")
        return Promise.resolve(
          ok(
            JSON.stringify(
              over.base === null
                ? { defaultBranchRef: {} }
                : { defaultBranchRef: { name: over.base ?? "main" } },
            ),
          ),
        );
      if (argv[0] === "pr")
        return Promise.resolve(
          over.viewFail ? refused() : ok(JSON.stringify(view)),
        );
      if (argv[0] === "api")
        return Promise.resolve(
          over.filesFail
            ? refused()
            : ok(
                pages
                  .flat()
                  .map((entry) => JSON.stringify(entry))
                  .join("\n"),
              ),
        );
      return Promise.resolve(refused());
    },
  };
  return { proc, environment: { select: () => ({ PATH: "tools" }) }, calls };
}

function setupPending(targets: readonly string[] = ["docs/a.md"]) {
  const state = memoryState();
  const entry = loadEntry("memory");
  const crypto = {
    randomUUID: () => "u-doc-sync",
    sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
  };
  const services = (extra: Record<string, unknown> = {}) => ({
    state,
    levels: state,
    crypto,
    ...extra,
  });
  const proposed = entry["decision.propose"]!({
    input: { title: "First", text: "One." },
    config,
    services: services(),
  }) as { id: string; revision: number };
  const adopted = entry["decision.adopt"]!({
    input: {
      id: proposed.id,
      expectRevision: proposed.revision,
      approval: ownerApproval,
    },
    config,
    services: services(),
  }) as { id: string; revision: number };
  const next = entry["decision.supersede"]!({
    input: {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Second",
      text: "Two.",
      approval: ownerApproval,
      docTargets: [...targets],
    },
    config,
    services: services(),
  }) as { id: string; revision: number; docTargets: string[] };
  return { state, entry, crypto, next };
}

function callDocSync(
  entry: Record<
    string,
    (args: {
      input: unknown;
      config?: unknown;
      services: unknown;
      deadline?: number;
    }) => unknown
  >,
  state: unknown,
  crypto: unknown,
  provider: ReturnType<typeof docSyncProvider>,
  input: Record<string, unknown>,
): Promise<DocSyncResult> {
  return entry["decision.doc-sync"]!({
    input,
    config,
    deadline: Date.now() + 30_000,
    services: {
      state,
      levels: state,
      crypto,
      process: provider.proc,
      environment: provider.environment,
    },
  }) as Promise<DocSyncResult>;
}

async function refusal(
  promise: Promise<unknown>,
): Promise<{ code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    return (error as { error: { code: string; message: string } }).error;
  }
  throw new Error("expected a refusal");
}

function pendingTargets(state: ReturnType<typeof memoryState>) {
  return state
    .list("doc-sync/")
    .filter(
      (record) => (record.value as { status: string }).status === "pending",
    )
    .map((record) => (record.value as { target: string }).target);
}

test("doc-sync clears matched obligations from verified merged PR evidence in one write", async () => {
  const { state, entry, crypto, next } = setupPending([
    "docs/a.md",
    "docs/guide.md",
  ]);
  const provider = docSyncProvider({
    origin: "git@github.com:Acme/Widgets.git",
    files: [
      [
        { filename: "docs/a.md", status: "modified", previous_filename: null },
        { filename: "docs/guide.md", status: "added", previous_filename: null },
        {
          filename: "src/code.ts",
          status: "modified",
          previous_filename: null,
        },
      ],
    ],
    view: { changedFiles: 3 },
  });
  const before = state.counts.putMany;
  const result = await callDocSync(entry, state, crypto, provider, {
    id: next.id,
    expectRevision: next.revision,
    pr: 7,
  });
  expect(result.status).toBe("cleared");
  expect(result.id).toBe(next.id);
  expect(result.revision).toBe(2);
  expect(result.cleared.map((row) => row.target)).toEqual([
    "docs/a.md",
    "docs/guide.md",
  ]);
  expect(result.stillOpen).toEqual([]);
  expect(result.pr).toEqual({
    number: 7,
    url: DOC_SYNC_URL,
    repository: "github.com/acme/widgets",
    base: "main",
    mergeCommit: DOC_SYNC_MERGE,
    mergedAt: "2026-12-01T00:00:00Z",
  });
  expect(state.counts.putMany - before).toBe(1);
  const obligations = state.list("doc-sync/");
  expect(obligations).toHaveLength(2);
  for (const record of obligations) {
    const value = record.value as { status: string; receipt?: string };
    expect(value.status).toBe("cleared");
    expect(value.receipt).toBe(record.key.replace("doc-sync/", "doc-receipt/"));
  }
  const receipts = state.list("doc-receipt/");
  expect(receipts).toHaveLength(2);
  for (const record of receipts) {
    const value = record.value as {
      decisionId: string;
      target: string;
      pr: { mergeCommit: string; url: string };
      obligation: string;
    };
    expect(value.decisionId).toBe(next.id);
    expect(value.pr.mergeCommit).toBe(DOC_SYNC_MERGE);
    expect(value.pr.url).toBe(DOC_SYNC_URL);
  }
  const decision = state.get("decision/000000002")?.value as {
    pendingDocTargets?: string[];
    status: string;
  };
  expect(decision.status).toBe("adopted");
  expect(decision.pendingDocTargets).toBeUndefined();
}, 30_000);

test("doc-sync partial coverage clears matched targets and lists the rest open", async () => {
  const { state, entry, crypto, next } = setupPending([
    "docs/a.md",
    "docs/b.md",
    "docs/c.md",
  ]);
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
    files: [
      [
        { filename: "docs/a.md", status: "modified", previous_filename: null },
        { filename: "docs/b.md", status: "added", previous_filename: null },
      ],
    ],
    view: { changedFiles: 2 },
  });
  const result = await callDocSync(entry, state, crypto, provider, {
    id: next.id,
    expectRevision: next.revision,
    pr: DOC_SYNC_URL,
  });
  expect(result.status).toBe("cleared");
  expect(result.cleared.map((row) => row.target)).toEqual([
    "docs/a.md",
    "docs/b.md",
  ]);
  expect(result.stillOpen).toEqual(["docs/c.md"]);
  expect(pendingTargets(state)).toEqual(["docs/c.md"]);
  expect(state.list("doc-receipt/")).toHaveLength(2);
  const decision = state.get("decision/000000002")?.value as {
    pendingDocTargets?: string[];
  };
  expect(decision.pendingDocTargets).toEqual(["docs/c.md"]);
}, 30_000);

test("doc-sync refuses a PR reported for a different repository", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
    view: { url: "https://github.com/other/elsewhere/pull/7" },
  });
  const error = await refusal(
    callDocSync(entry, state, crypto, provider, {
      id: next.id,
      expectRevision: next.revision,
      pr: 7,
    }),
  );
  expect(error.code).toBe("INPUT_CONFLICT");
  expect(error.message).toContain("project repository");
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
  expect(state.list("doc-receipt/")).toHaveLength(0);
}, 30_000);

test("doc-sync refuses a PR URL argument naming a different repository", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
  });
  const error = await refusal(
    callDocSync(entry, state, crypto, provider, {
      id: next.id,
      expectRevision: next.revision,
      pr: "https://github.com/other/elsewhere/pull/7",
    }),
  );
  expect(error.code).toBe("INPUT_CONFLICT");
  expect(provider.calls.some((argv) => argv[0] === "pr")).toBe(false);
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
}, 30_000);

test("doc-sync refuses a PR merged into the wrong base branch", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
    base: "release",
    view: { baseRefName: "feature-x" },
  });
  const error = await refusal(
    callDocSync(entry, state, crypto, provider, {
      id: next.id,
      expectRevision: next.revision,
      pr: 7,
    }),
  );
  expect(error.code).toBe("PR_NOT_MERGED");
  expect(error.message).toContain("feature-x");
  expect(error.message).toContain("release");
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
}, 30_000);

test("doc-sync refuses a PR merged before the decision was recorded", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
    view: { mergedAt: "2026-01-01T00:00:00Z" },
  });
  const error = await refusal(
    callDocSync(entry, state, crypto, provider, {
      id: next.id,
      expectRevision: next.revision,
      pr: 7,
    }),
  );
  expect(error.code).toBe("PR_NOT_MERGED");
  expect(error.message).toContain("before");
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
}, 30_000);

test("doc-sync refuses a closed unmerged PR", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
    view: { state: "CLOSED", mergeCommit: null, mergedAt: null },
  });
  const error = await refusal(
    callDocSync(entry, state, crypto, provider, {
      id: next.id,
      expectRevision: next.revision,
      pr: 7,
    }),
  );
  expect(error.code).toBe("PR_NOT_MERGED");
  expect(error.message).toContain("CLOSED");
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
  expect(state.list("doc-receipt/")).toHaveLength(0);
}, 30_000);

test("doc-sync refuses a truncated changed-file list and clears nothing", async () => {
  const { state, entry, crypto, next } = setupPending([
    "docs/a.md",
    "docs/b.md",
  ]);
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
    files: [
      [{ filename: "docs/a.md", status: "modified", previous_filename: null }],
    ],
    view: { changedFiles: 2 },
  });
  const error = await refusal(
    callDocSync(entry, state, crypto, provider, {
      id: next.id,
      expectRevision: next.revision,
      pr: 7,
    }),
  );
  expect(error.code).toBe("UNAVAILABLE");
  expect(error.message).toContain("incomplete");
  expect(pendingTargets(state)).toEqual(["docs/a.md", "docs/b.md"]);
  expect(state.list("doc-receipt/")).toHaveLength(0);
}, 30_000);

test("doc-sync refuses a changed-file list longer than the provider count", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
    files: [
      [
        { filename: "docs/a.md", status: "modified", previous_filename: null },
        {
          filename: "docs/extra.md",
          status: "modified",
          previous_filename: null,
        },
      ],
    ],
    view: { changedFiles: 1 },
  });
  const error = await refusal(
    callDocSync(entry, state, crypto, provider, {
      id: next.id,
      expectRevision: next.revision,
      pr: 7,
    }),
  );
  expect(error.code).toBe("UNAVAILABLE");
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
}, 30_000);

test("doc-sync refuses a spoofed merge commit SHA", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
    view: { mergeCommit: { oid: "not-a-sha" } },
  });
  const error = await refusal(
    callDocSync(entry, state, crypto, provider, {
      id: next.id,
      expectRevision: next.revision,
      pr: 7,
    }),
  );
  expect(error.code).toBe("UNAVAILABLE");
  expect(error.message).toContain("merge commit");
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
}, 30_000);

test("doc-sync refuses provider evidence for a different pull request number", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
    view: { url: "https://github.com/acme/widgets/pull/99" },
  });
  const error = await refusal(
    callDocSync(entry, state, crypto, provider, {
      id: next.id,
      expectRevision: next.revision,
      pr: 7,
    }),
  );
  expect(error.code).toBe("UNAVAILABLE");
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
}, 30_000);

test("doc-sync does not clear a target whose file was deleted", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
    files: [
      [{ filename: "docs/a.md", status: "removed", previous_filename: null }],
    ],
  });
  const result = await callDocSync(entry, state, crypto, provider, {
    id: next.id,
    expectRevision: next.revision,
    pr: 7,
  });
  expect(result.status).toBe("open");
  expect(result.cleared).toEqual([]);
  expect(result.stillOpen).toEqual(["docs/a.md"]);
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
  expect(state.list("doc-receipt/")).toHaveLength(0);
}, 30_000);

test("doc-sync clears the post-rename path but not the pre-rename path", async () => {
  const renamed = setupPending(["docs/new-name.md"]);
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
    files: [
      [
        {
          filename: "docs/new-name.md",
          status: "renamed",
          previous_filename: "docs/old-name.md",
        },
      ],
    ],
  });
  const result = await callDocSync(
    renamed.entry,
    renamed.state,
    renamed.crypto,
    provider,
    { id: renamed.next.id, expectRevision: renamed.next.revision, pr: 7 },
  );
  expect(result.status).toBe("cleared");
  expect(result.cleared.map((row) => row.target)).toEqual(["docs/new-name.md"]);

  const oldPath = setupPending(["docs/old-name.md"]);
  const replay = await callDocSync(
    oldPath.entry,
    oldPath.state,
    oldPath.crypto,
    provider,
    { id: oldPath.next.id, expectRevision: oldPath.next.revision, pr: 7 },
  );
  expect(replay.status).toBe("open");
  expect(replay.stillOpen).toEqual(["docs/old-name.md"]);
  expect(pendingTargets(oldPath.state)).toEqual(["docs/old-name.md"]);
}, 30_000);

test("doc-sync replay of the same PR returns the existing receipt without writing", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
  });
  const first = await callDocSync(entry, state, crypto, provider, {
    id: next.id,
    expectRevision: next.revision,
    pr: 7,
  });
  expect(first.status).toBe("cleared");
  const writes = state.counts.putMany;
  const callsMade = provider.calls.length;
  const second = await callDocSync(entry, state, crypto, provider, {
    id: next.id,
    expectRevision: next.revision,
    pr: 7,
  });
  expect(second.status).toBe("replayed");
  expect(second.receipts).toEqual(first.receipts);
  expect(second.cleared).toEqual([]);
  expect(state.counts.putMany).toBe(writes);
  expect(provider.calls.length).toBe(callsMade);
}, 30_000);

test("doc-sync fails its conditional write when the decision was superseded concurrently", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
  });
  const origPutMany = state.putMany.bind(state);
  let raced = false;
  const racedState = {
    ...state,
    putMany(
      entries: Parameters<typeof state.putMany>[0],
      options?: Parameters<typeof state.putMany>[1],
    ) {
      if (!raced) {
        raced = true;
        const current = state.get("decision/000000002")!;
        origPutMany(
          [
            {
              key: current.key,
              value: current.value,
              expectRevision: current.revision,
            },
          ],
          options,
        );
      }
      return origPutMany(entries, options);
    },
  };
  const error = await refusal(
    callDocSync(entry, racedState, crypto, provider, {
      id: next.id,
      expectRevision: next.revision,
      pr: 7,
    }),
  );
  expect(error.code).toBe("REVISION_CONFLICT");
  expect(error.message).toContain("nothing was cleared");
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
  expect(state.list("doc-receipt/")).toHaveLength(0);
}, 30_000);

test("doc-sync fails its conditional write when an obligation changed under it", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
  });
  const obligationKey = state.list("doc-sync/")[0]!.key;
  const origPutMany = state.putMany.bind(state);
  let raced = false;
  const racedState = {
    ...state,
    putMany(
      entries: Parameters<typeof state.putMany>[0],
      options?: Parameters<typeof state.putMany>[1],
    ) {
      if (!raced) {
        raced = true;
        const current = state.get(obligationKey)!;
        origPutMany(
          [
            {
              key: obligationKey,
              value: current.value,
              expectRevision: current.revision,
            },
          ],
          options,
        );
      }
      return origPutMany(entries, options);
    },
  };
  const error = await refusal(
    callDocSync(entry, racedState, crypto, provider, {
      id: next.id,
      expectRevision: next.revision,
      pr: 7,
    }),
  );
  expect(error.code).toBe("REVISION_CONFLICT");
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
  expect(state.list("doc-receipt/")).toHaveLength(0);
}, 30_000);

test("doc-sync propagates a cloud-bound write refusal without clearing", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
  });
  const refusedState = {
    ...state,
    putMany(): never {
      throw new ForgeFailure({
        code: "UNAVAILABLE",
        message:
          "This project is connected to Forge cloud. Local project-state writes are unavailable because this block has no cloud version.",
        retry: "never",
      });
    },
  };
  const error = await refusal(
    callDocSync(entry, refusedState, crypto, provider, {
      id: next.id,
      expectRevision: next.revision,
      pr: 7,
    }),
  );
  expect(error.code).toBe("UNAVAILABLE");
  expect(error.message).toContain("connected to Forge cloud");
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
  expect(state.list("doc-receipt/")).toHaveLength(0);
}, 30_000);

test("doc-sync refuses when process or environment services are missing", async () => {
  const { state, entry, crypto, next } = setupPending();
  const result = entry["decision.doc-sync"]!({
    input: { id: next.id, expectRevision: next.revision, pr: 7 },
    config,
    deadline: Date.now() + 30_000,
    services: { state, levels: state, crypto },
  }) as Promise<unknown>;
  const error = await refusal(result);
  expect(error.code).toBe("UNAVAILABLE");
  expect(error.message).toContain("process and environment");
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
}, 30_000);

test("doc-sync reports none for a decision with no pending obligations", async () => {
  const { state, entry, crypto, next } = setupPending([]);
  const provider = docSyncProvider();
  const result = await callDocSync(entry, state, crypto, provider, {
    id: next.id,
    expectRevision: next.revision,
    pr: 7,
  });
  expect(result.status).toBe("none");
  expect(result.stillOpen).toEqual([]);
  expect(provider.calls).toEqual([]);
}, 30_000);

test("doc-sync refuses a superseded decision", async () => {
  const { state, entry, crypto, next } = setupPending();
  entry["decision.supersede"]!({
    input: {
      id: next.id,
      expectRevision: next.revision,
      title: "Third",
      text: "Three.",
      approval: ownerApproval,
    },
    config,
    services: { state, levels: state, crypto },
  });
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
  });
  const error = await refusal(
    callDocSync(entry, state, crypto, provider, {
      id: next.id,
      expectRevision: next.revision + 1,
      pr: 7,
    }),
  );
  expect(error.code).toBe("INPUT_CONFLICT");
  expect(error.message).toContain("superseded");
  expect(
    state
      .list("doc-sync/D-002/")
      .map((record) => (record.value as { status: string }).status),
  ).toEqual(["pending"]);
  expect(state.list("doc-receipt/")).toHaveLength(0);
}, 30_000);

test("doc-sync refuses a stale expectRevision with no prior receipts", async () => {
  const { state, entry, crypto, next } = setupPending();
  const provider = docSyncProvider({
    origin: "https://github.com/acme/widgets.git",
  });
  const error = await refusal(
    callDocSync(entry, state, crypto, provider, {
      id: next.id,
      expectRevision: next.revision + 9,
      pr: 7,
    }),
  );
  expect(error.code).toBe("REVISION_CONFLICT");
  expect(pendingTargets(state)).toEqual(["docs/a.md"]);
}, 30_000);

test("doc-sync on a cloud-bound project is refused before any provider read", async () => {
  const { h: harness, adopted } = await setupAdopted({}, [
    "memory:write",
    "decision:write",
    "external:process",
    "external:network",
    "environment:read",
  ]);
  const superseded = done(
    await harness.call("decision.supersede", {
      id: adopted.id,
      expectRevision: adopted.revision,
      title: "Second",
      text: "Two.",
      approval: ownerApproval,
      docTargets: ["docs/a.md"],
    }),
  ) as { id: string; revision: number };
  const forgeDir = join(harness.root, ".forge");
  const manifestPath = join(forgeDir, "project.json");
  if (!existsSync(manifestPath))
    writeFileSync(
      manifestPath,
      JSON.stringify({ schema: 1, id: fx.PROJECT_ID }),
    );
  const identity = (
    JSON.parse(readFileSync(manifestPath, "utf8")) as { id: string }
  ).id;
  writeFileSync(
    join(forgeDir, "cloud.json"),
    JSON.stringify(fx.bindingFor({ identity })),
  );
  const result = await harness.call("decision.doc-sync", {
    id: superseded.id,
    expectRevision: superseded.revision,
    pr: 7,
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error.code).toBe("UNAVAILABLE");
    expect(result.error.message).toContain("connected to Forge cloud");
  }
}, 30_000);

test("doc-sync schemas validate expected shapes", () => {
  const inputProblems = blockSchema("memory", "doc-sync.input.json");
  expect(inputProblems({ id: "D-002", expectRevision: 1, pr: 7 })).toEqual([]);
  expect(
    inputProblems({
      id: "D-002",
      expectRevision: 1,
      pr: "https://github.com/acme/widgets/pull/7",
    }),
  ).toEqual([]);
  for (const field of [
    "mergeCommit",
    "verified",
    "receipt",
    "sha",
    "bypass",
    "changedFiles",
  ]) {
    expect(
      inputProblems({
        id: "D-002",
        expectRevision: 1,
        pr: 7,
        [field]: "spoof",
      }).length,
    ).toBeGreaterThan(0);
  }
  expect(inputProblems({ id: "D-002", pr: 7 }).length).toBeGreaterThan(0);
  const outputProblems = blockSchema("memory", "doc-sync.output.json");
  expect(
    outputProblems({
      status: "cleared",
      id: "D-002",
      revision: 2,
      pr: {
        number: 7,
        url: DOC_SYNC_URL,
        repository: "github.com/acme/widgets",
        base: "main",
        mergeCommit: DOC_SYNC_MERGE,
        mergedAt: "2026-12-01T00:00:00Z",
      },
      cleared: [
        {
          target: "docs/a.md",
          obligation: "doc-sync/D-002/r000000001/abc",
          receipt: "doc-receipt/D-002/r000000001/abc",
        },
      ],
      receipts: [
        {
          key: "doc-receipt/D-002/r000000001/abc",
          target: "docs/a.md",
          number: 7,
          url: DOC_SYNC_URL,
          mergeCommit: DOC_SYNC_MERGE,
          mergedAt: "2026-12-01T00:00:00Z",
        },
      ],
      stillOpen: [],
    }),
  ).toEqual([]);
}, 30_000);

async function snapshotStores(harness: Harness) {
  const project = new LocalState(join(harness.root, ".forge", "state.sqlite"));
  const device = LocalState.deviceRecords(harness.deviceRoot);
  const projectLease = await project.acquire(false);
  const deviceLease = await device.acquire(false);
  try {
    return {
      records: projectLease.value?.list("forge/memory") ?? [],
      events: projectLease.value?.events("forge/memory") ?? [],
      approvals: deviceLease.value?.list("forge/core-approvals") ?? [],
    };
  } finally {
    await projectLease.close();
    await deviceLease.close();
  }
}

async function sendWithActor(
  harness: Harness,
  op: string,
  input: Record<string, unknown>,
  caller: "agent" | "human",
  actorId: string,
) {
  return dispatch(harness.assembly.catalog, op, input, {
    caller,
    context: {
      actor: { kind: caller, id: actorId },
      project: { id: harness.root, root: harness.root },
      device: { id: harness.deviceRoot },
    },
  });
}

test("replay of committed supersede returns original result without fresh approval or writes", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const payload = {
    id: adopted.id,
    expectRevision: adopted.revision,
    title: "Second",
    text: "Two.",
    approval: ownerApproval,
    docTargets: ["docs/a.md"],
    intent_id: "replay-approved-1",
  };
  const ask = await sendWithActor(
    harness,
    "decision.supersede",
    payload,
    "human",
    "tester",
  );
  expect(ask.ok).toBe(false);
  if (ask.ok) return;
  expect(ask.error.code).toBe("APPROVAL_REQUIRED");
  const relayed = {
    ...payload,
    approval: approvalReply(
      ask,
      { harness: "packed-fixture", thread: "packed-owner-chat" },
      "yes",
    ),
  };
  const committed = done(
    await sendWithActor(
      harness,
      "decision.supersede",
      relayed,
      "human",
      "tester",
    ),
  );
  const before = await snapshotStores(harness);
  const otherApproval = await sendWithActor(
    harness,
    "decision.supersede",
    payload,
    "human",
    "tester",
  );
  const retryRelayed = done(
    await sendWithActor(
      harness,
      "decision.supersede",
      relayed,
      "human",
      "tester",
    ),
  );
  const after = await snapshotStores(harness);
  expect(otherApproval).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(retryRelayed).toEqual(committed);
  expect(after).toEqual(before);
}, 60_000);

test("replay of committed supersede with changed input refuses without consuming approval", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const payload = {
    id: adopted.id,
    expectRevision: adopted.revision,
    title: "Second",
    text: "Two.",
    approval: ownerApproval,
    docTargets: ["docs/a.md"],
    intent_id: "replay-conflict-1",
  };
  done(await dispatchCall(harness, "decision.supersede", payload));
  const before = await snapshotStores(harness);
  const changed = await sendWithActor(
    harness,
    "decision.supersede",
    { ...payload, title: "Changed" },
    "human",
    "tester",
  );
  const after = await snapshotStores(harness);
  expect(changed.ok).toBe(false);
  if (!changed.ok) expect(changed.error.code).toBe("INPUT_CONFLICT");
  expect(after).toEqual(before);
}, 60_000);

test("supersede with a new intent_id still requires approval", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const payload = {
    id: adopted.id,
    expectRevision: adopted.revision,
    title: "Second",
    text: "Two.",
    approval: ownerApproval,
    docTargets: ["docs/a.md"],
    intent_id: "replay-new-1",
  };
  done(await dispatchCall(harness, "decision.supersede", payload));
  const next = await sendWithActor(
    harness,
    "decision.supersede",
    { ...payload, intent_id: "replay-new-2" },
    "human",
    "tester",
  );
  expect(next.ok).toBe(false);
  if (!next.ok) expect(next.error.code).toBe("APPROVAL_REQUIRED");
}, 60_000);

test("supersede replay does not leak across callers or projects", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const payload = {
    id: adopted.id,
    expectRevision: adopted.revision,
    title: "Second",
    text: "Two.",
    approval: ownerApproval,
    docTargets: ["docs/a.md"],
    intent_id: "replay-scope-1",
  };
  done(await dispatchCall(harness, "decision.supersede", payload));
  const otherCaller = await sendWithActor(
    harness,
    "decision.supersede",
    payload,
    "agent",
    "agent-one",
  );
  expect(otherCaller.ok).toBe(false);
  if (!otherCaller.ok) {
    expect(otherCaller.error.code).toBe("INPUT_CONFLICT");
    expect(otherCaller.result).toBeUndefined();
  }
  const other = await openHarness(["memory"], {
    "memory.decisions": { idPattern: "D-NNN" },
  });
  try {
    const otherProject = await sendWithActor(
      other,
      "decision.supersede",
      payload,
      "human",
      "tester",
    );
    expect(otherProject.ok).toBe(false);
    if (!otherProject.ok)
      expect(otherProject.error.code).toBe("APPROVAL_REQUIRED");
  } finally {
    await other.close();
  }
}, 60_000);

test("uncommitted supersede with intent_id still requires approval", async () => {
  const { h: harness, adopted } = await setupAdopted();
  const payload = {
    id: adopted.id,
    expectRevision: adopted.revision,
    title: "Second",
    text: "Two.",
    approval: ownerApproval,
    docTargets: ["docs/a.md"],
    intent_id: "replay-uncommitted-1",
  };
  const first = await sendWithActor(
    harness,
    "decision.supersede",
    payload,
    "human",
    "tester",
  );
  const second = await sendWithActor(
    harness,
    "decision.supersede",
    payload,
    "human",
    "tester",
  );
  expect(first.ok).toBe(false);
  expect(second.ok).toBe(false);
  if (!first.ok) expect(first.error.code).toBe("APPROVAL_REQUIRED");
  if (!second.ok) expect(second.error.code).toBe("APPROVAL_REQUIRED");
}, 60_000);
