import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  memoryOwnerAsk,
  memoryOwnerDisplayAsk,
} from "../../../src/assembly/approval.ts";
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

async function setupAdopted(settings: Readonly<Record<string, unknown>> = {}) {
  h = await openHarness(["memory"], {
    "memory.decisions": { idPattern: "D-NNN" },
    ...settings,
  });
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
