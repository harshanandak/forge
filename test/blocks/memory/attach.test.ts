import { expect, test } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localCall } from "../../../src/assembly/index.ts";
import { runCli } from "../../../src/surface/cli.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import {
  blockSchema,
  done,
  loadEntry,
  memoryState,
  memoryTimings,
  openHarness,
  ownerApproval,
  type Harness,
} from "./lib.ts";

const integrationTest = (
  name: string,
  run: () => Promise<void>,
  timeout: number,
) => test(name, () => memoryTimings(run), timeout);

interface Identity {
  id: string;
  revision: number;
  scope: string;
}
interface Attached {
  text: { kind: string; source: string; text: string };
  receipt: {
    selected: (Identity & { reasons: string[] })[];
    omitted: (Identity & { reason: string })[];
    omittedCount: number;
    packet: { utf8Bytes: number; characters: number; characterUnit: string };
    cap: { limit: number; used: number; unit: string };
    warnings: { code: string; message: string }[];
  };
}
function put(
  state: ReturnType<typeof memoryState>,
  n: number,
  text: string,
  extra = {},
  revision = 0,
) {
  state.put(
    `note/${String(n).padStart(9, "0")}`,
    { text, tags: ["on:memory"], links: [], previous: [], ...extra },
    { expectRevision: revision },
  );
}
async function attach(
  state: ReturnType<typeof memoryState>,
  input: unknown = {},
): Promise<Attached> {
  const entry = loadEntry("memory");
  expect(Object.keys(entry)).toContain("memory.attach");
  const result = (await entry["memory.attach"]!({
    input,
    services: { state, levels: state },
  })) as Attached;
  expect(
    blockSchema("memory", "attach.output.json", ["rules.output.json"])(
      JSON.parse(JSON.stringify(result)),
    ),
  ).toEqual([]);
  expect(result.text).toMatchObject({
    kind: "untrusted",
    source: "memory:attach",
  });
  expect(result.receipt.packet).toEqual({
    utf8Bytes: Buffer.byteLength(result.text.text),
    characters: [...result.text.text].length,
    characterUnit: "Unicode code points",
  });
  expect(result.receipt.cap.used).toBe(Buffer.byteLength(result.text.text));
  return result;
}

test("later paths attach new notes once, labels match exactly, and edited revisions return", async () => {
  const state = memoryState();
  put(state, 1, "memory note");
  put(state, 2, "docs note", { tags: ["on:docs"] });
  put(state, 3, "no substring match", { tags: ["on:mem"] });
  const first = await attach(state, { paths: ["src/blocks/MEMORY/index.cts"] });
  expect(first.receipt.selected).toEqual([
    {
      id: "device/note-1",
      revision: 1,
      scope: "general",
      reasons: ["on:memory"],
    },
  ]);
  const second = await attach(state, {
    paths: ["src\\blocks\\memory\\index.cts", "docs/guide.md"],
    seen: first.receipt.selected,
  });
  expect(second.receipt.selected.map((n) => n.id)).toEqual(["device/note-2"]);
  expect(second.receipt.omitted).toEqual([
    { id: "device/note-1", revision: 1, scope: "general", reason: "seen" },
  ]);
  expect(
    (await attach(state, { labels: ["MEMORY"] })).receipt.selected,
  ).toEqual(first.receipt.selected);
  put(state, 1, "edited memory", {}, 1);
  expect(
    (await attach(state, { labels: ["memory"], seen: first.receipt.selected }))
      .receipt.selected[0]?.revision,
  ).toBe(2);
  expect((await attach(state)).receipt.selected).toEqual([]);
}, 30_000);

test("only rules scopes and levels apply even to asked ids, with asked order then scope and note number", async () => {
  const project = memoryState();
  const state = memoryState(undefined, {
    inProject: true,
    defaultScope: "forge",
    project: () =>
      Promise.resolve({
        identity: { id: "0123456789abcdef", name: "forge" },
        projectId: "0123456789abcdef",
        state: project,
      }),
    peer: () => {
      throw new Error("must not read a peer");
    },
  });
  put(state, 1, "project scope", { scope: "forge" });
  put(state, 2, "general");
  put(project, 1, "unscoped project");
  put(project, 2, "general in project", { scope: "general" });
  put(state, 3, "foreign", { scope: "other" });
  put(state, 4, "forgotten", { deleted: true });
  put(state, 5, "explicit only", { tags: [] });
  const result = await attach(state, {
    ids: [
      "device/note-5",
      "device/note-1",
      "device/note-5",
      "device/note-3",
      "device/note-4",
      "project/1111111111111111/note-1",
    ],
    labels: ["memory"],
  });
  expect(result.receipt.selected.map((n) => n.id)).toEqual([
    "device/note-5",
    "device/note-1",
    "device/note-2",
    "project/0123456789abcdef/note-2",
    "project/0123456789abcdef/note-1",
  ]);
  expect(result.receipt.selected[1]?.reasons).toEqual(["asked", "on:memory"]);
  expect(result.text.text).not.toContain("foreign");
  expect(result.text.text).not.toContain("forgotten");
}, 30_000);

test("whole neutralized UTF8 lines fit exactly; oversized matches are named and asked notes warn", async () => {
  const state = memoryState();
  const prefix = "- [general] device/note-1 (created 2026-10-18) ";
  const text =
    "é".repeat(Math.floor((4096 - Buffer.byteLength(prefix)) / 2)) +
    "a".repeat((4096 - Buffer.byteLength(prefix)) % 2);
  put(state, 1, text);
  put(state, 2, "over budget");
  const exact = await attach(state, { labels: ["memory"] });
  expect(exact.receipt.cap).toMatchObject({
    limit: 4096,
    used: 4096,
    unit: "UTF-8 bytes",
  });
  expect(exact.receipt.omitted).toEqual([
    {
      id: "device/note-2",
      revision: 1,
      scope: "general",
      reason: "over-budget",
    },
  ]);
  put(state, 1, "😀⟦中⟧".repeat(1000), {}, 1);
  const skipped = await attach(state, { paths: ["file.memory"] });
  expect(skipped.receipt.selected.map((n) => n.id)).toEqual(["device/note-2"]);
  const asked = await attach(state, { ids: ["device/note-1"] });
  expect(asked.receipt.selected[0]?.reasons).toEqual(["asked"]);
  expect(asked.receipt.cap.used).toBeGreaterThan(4096);
  expect(asked.receipt.warnings).toHaveLength(1);
  expect(asked.receipt.warnings[0]?.message).toContain("device/note-1");
  expect(asked.text.text).toContain("😀(中)");
}, 30_000);

test("attach preserves rules output byte for byte and never writes state", async () => {
  const state = memoryState(undefined, {
    warnings: [{ code: "HOST_WARNING", message: "host warning" }],
  });
  put(state, 1, "rule memory", { tags: ["rule", "on:memory"] });
  const rules = () =>
    loadEntry("memory")["memory.rules"]!({
      input: { notes: true },
      services: { state, levels: state },
    });
  const before = JSON.stringify(await rules());
  const writes = [state.counts.put, state.counts.putMany];
  const first = await attach(state, { labels: ["memory"] });
  await attach(state, { ids: ["device/note-1"], seen: first.receipt.selected });
  expect(first.receipt.warnings).toEqual([
    { code: "HOST_WARNING", message: "host warning" },
  ]);
  expect(JSON.stringify(await rules())).toBe(before);
  expect([state.counts.put, state.counts.putMany]).toEqual(writes);
}, 30_000);

test("attachment scans beyond the first page and ignores empty path segments", async () => {
  const state = memoryState();
  for (let n = 1; n <= 205; n++) put(state, n, "irrelevant", { tags: [] });
  put(state, 206, "late match");
  put(state, 207, "empty signal", { tags: ["on:"] });
  const result = await attach(state, { paths: ["/src//memory/index.cts"] });
  expect(result.receipt.selected.map((note) => note.id)).toEqual([
    "device/note-206",
  ]);
}, 30_000);

test("attach bounds omission details to the first 50 and counts seen and over-budget notes", async () => {
  const state = memoryState();
  for (let n = 1; n <= 100; n++) put(state, n, "x".repeat(8000));
  const result = await attach(state, {
    labels: ["memory"],
    seen: [{ id: "device/note-1", revision: 1 }],
  });
  expect(result.receipt.selected).toEqual([]);
  expect(result.receipt.omitted).toHaveLength(50);
  expect(result.receipt.omittedCount).toBe(100);
  expect(result.receipt.omitted.map((note) => note.id)).toEqual(
    Array.from({ length: 50 }, (_, i) => `device/note-${i + 1}`),
  );
  expect(result.receipt.omitted[0]?.reason).toBe("seen");
  expect(result.receipt.omitted[49]?.reason).toBe("over-budget");
  const validate = blockSchema("memory", "attach.output.json", [
    "rules.output.json",
  ]);
  expect(
    validate({
      ...result,
      receipt: { ...result.receipt, omittedCount: undefined },
    }),
  ).not.toEqual([]);
  expect(
    validate({
      ...result,
      receipt: {
        ...result.receipt,
        omitted: [...result.receipt.omitted, result.receipt.omitted[0]],
      },
    }),
  ).not.toEqual([]);
}, 30_000);

test("attach delivers large asked notes within the response ceiling and names the rest", async () => {
  const state = memoryState();
  const ids = Array.from({ length: 33 }, (_, i) => `device/note-${i + 1}`);
  for (let n = 1; n <= 33; n++) put(state, n, "x".repeat(8000));
  const result = await attach(state, { ids });
  expect(result.receipt.selected.length).toBeGreaterThan(0);
  expect(result.receipt.selected.length).toBeLessThan(33);
  expect(result.receipt.selected.map((note) => note.id)).toEqual(
    ids.slice(0, result.receipt.selected.length),
  );
  expect(result.receipt.omitted.map((note) => note.id)).toEqual(
    ids.slice(result.receipt.selected.length),
  );
  expect(
    result.receipt.omitted.every((note) => note.reason === "response-limit"),
  ).toBe(true);
  expect(result.receipt.omittedCount).toBe(33 - result.receipt.selected.length);
  expect(result.receipt.warnings).toContainEqual({
    code: "ATTACH_RESPONSE_LIMIT",
    message: `${result.receipt.omittedCount} asked notes exceeded the response limit; request them again in another call.`,
  });
  expect(
    result.receipt.warnings.some(
      (warning) => warning.code === "ATTACH_OVER_BUDGET",
    ),
  ).toBe(true);
  expect(result.text.text.length).toBeLessThan(262_144);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(1_048_576);
}, 30_000);

test("33 maximum-size asked notes use one store read and never JSON-encode note-sized data", async () => {
  const state = memoryState();
  const ids = Array.from({ length: 33 }, (_, i) => `device/note-${i + 1}`);
  for (let n = 1; n <= 33; n++)
    put(state, n, (n === 1 ? "\u0000" : "x").repeat(8000), {
      createdAt: "2026-10-18T00:00:00Z",
      changedAt: "2026-10-18T00:00:00Z",
    });
  let noteSizedEncodes = 0;
  const entry = loadEntry("memory", undefined, {
    JSON: {
      stringify(value: unknown) {
        const encoded = JSON.stringify(value);
        if (encoded !== undefined && Buffer.byteLength(encoded) >= 8000)
          noteSizedEncodes++;
        return encoded;
      },
    },
  });
  const result = (await entry["memory.attach"]!({
    input: { ids },
    services: { state, levels: state },
  })) as Attached;
  expect(result.receipt.selected[0]?.id).toBe(ids[0]);
  expect(result.text.text).toContain("\u0000".repeat(8000));
  expect(result.receipt.omittedCount).toBeGreaterThan(0);
  expect(state.counts.list).toBe(1);
  expect(state.counts.listedRecords).toBe(33);
  expect(state.counts.get + state.counts.history).toBe(0);
  expect(noteSizedEncodes).toBe(0);
}, 30_000);

test("JSON escapes and Unicode retain the exact response ceiling", async () => {
  const prefix = "- [general] device/note-1 (created 2026-10-18) ";
  // Include short/long escapes, paired/lone surrogates and neutralized fence delimiters.
  const raw = '\u0000\b\u0001"\\é中😀\ud800x\udc00⟦⟧'.repeat(100);
  const neutralized = raw.replaceAll("⟦", "(").replaceAll("⟧", ")");
  const encodedSize = (filler: number) => {
    const line = prefix + neutralized + "x".repeat(filler);
    return Buffer.byteLength(
      JSON.stringify([
        line,
        {
          id: "device/note-1",
          revision: 1,
          scope: "general",
          reasons: ["asked"],
        },
        {
          code: "ATTACH_OVER_BUDGET",
          message: `Asked note device/note-1 exceeds the 4096 UTF-8 byte budget (${Buffer.byteLength(line)} bytes used).`,
        },
      ]),
    );
  };
  let filler = 131072 - encodedSize(0);
  filler += 131072 - encodedSize(filler);
  expect(encodedSize(filler)).toBe(131072);
  const state = memoryState();
  const timestamps = {
    createdAt: "2026-10-18T00:00:00Z",
    changedAt: "2026-10-18T00:00:00Z",
  };
  put(state, 1, raw + "x".repeat(filler), timestamps);
  const exact = await attach(state, { ids: ["device/note-1"] });
  expect(exact.receipt.selected.map((note) => note.id)).toEqual([
    "device/note-1",
  ]);
  expect(exact.text.text).toBe(prefix + neutralized + "x".repeat(filler));
  put(state, 1, raw + "x".repeat(filler + 1), timestamps, 1);
  const over = await attach(state, { ids: ["device/note-1"] });
  expect(over.receipt.selected).toEqual([]);
  expect(over.receipt.omitted).toEqual([
    {
      id: "device/note-1",
      revision: 2,
      scope: "general",
      reason: "response-limit",
    },
  ]);
}, 30_000);

async function restore(
  h: Harness,
  count: number,
  text: string | ((index: number) => string),
) {
  for (let start = 0; start < count; start += 25)
    done(
      await h.call("memory.restore", {
        format: "forge.memory.export/2",
        level: "device",
        approval: ownerApproval,
        notes: Array.from({ length: Math.min(25, count - start) }, (_, i) => ({
          id: `device/note-${start + i + 1}`,
          scope: "general",
          tags: ["on:memory"],
          links: [],
          text: {
            kind: "untrusted",
            source: "seed",
            text: typeof text === "string" ? text : text(start + i),
          },
        })),
      }),
    );
}

interface Receipt {
  selected: { id: string }[];
  omitted: { id: string; revision: number; scope: string; reason: string }[];
  omittedCount: number;
  warnings: { code: string; message: string }[];
}

function snapshot(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => {
        const path = join(e.parentPath, e.name);
        return [path, readFileSync(path).toString("base64")];
      }),
  );
}
integrationTest(
  "integration: attach CLI and MCP agree, exclude another project's notes, and leave all store files unchanged",
  async () => {
    const alpha = await openHarness(["memory"], { "memory.scope": "alpha" });
    const beta = await openHarness(
      ["memory"],
      {},
      { deviceRoot: alpha.deviceRoot, project: "beta" },
    );
    try {
      const seed = async (
        h: typeof alpha,
        level: string,
        scope: string,
        text: string,
      ) => {
        const id = `${level === "device" ? "device" : "project/0123456789abcdef"}/note-1`;
        done(
          await h.call("memory.restore", {
            format: "forge.memory.export/2",
            level,
            approval: ownerApproval,
            notes: [
              {
                id,
                scope,
                tags: ["on:memory"],
                links: [],
                text: { kind: "untrusted", source: "seed", text },
              },
            ],
          }),
        );
        return (
          done(await h.call("memory.export", { level })) as {
            notes: { id: string }[];
          }
        ).notes[0]!;
      };
      const general = await seed(alpha, "device", "general", "shared memory");
      const foreign = await seed(
        beta,
        "project",
        "general",
        "foreign project memory",
      );
      done(
        await alpha.call("memory.restore", {
          format: "forge.memory.export/2",
          level: "device",
          approval: ownerApproval,
          notes: [
            {
              id: "device/note-2",
              scope: "beta",
              tags: ["on:memory"],
              links: [],
              text: {
                kind: "untrusted",
                source: "seed",
                text: "foreign scoped memory",
              },
            },
          ],
        }),
      );
      const options = localCall(alpha.assembly);
      const before = snapshot(alpha.work);
      const rules = JSON.stringify(
        done(await alpha.call("memory.rules", { notes: true })),
      );
      const input = {
        paths: ["src/blocks/memory/index.cts"],
        ids: [foreign.id],
      };
      const cli = (
        await runCli(
          alpha.assembly.catalog,
          ["memory", "attach", "--input", JSON.stringify(input)],
          options,
        )
      ).envelope;
      expect(cli.ok).toBe(true);
      const mcp = createMcpHandlers(alpha.assembly.catalog, {}, options);
      expect(await mcp.callTool("memory_attach", input)).toEqual(cli);
      const result = done(cli) as {
        receipt: { selected: { id: string; revision: number }[] };
      };
      expect(result.receipt.selected.map((n) => n.id)).toEqual([general.id]);
      expect(
        (
          await runCli(
            alpha.assembly.catalog,
            [
              "memory",
              "attach",
              "--input",
              JSON.stringify({ ...input, seen: result.receipt.selected }),
            ],
            options,
          )
        ).envelope.ok,
      ).toBe(true);
      expect(
        JSON.stringify(done(await alpha.call("memory.rules", { notes: true }))),
      ).toBe(rules);
      expect(snapshot(alpha.work)).toEqual(before);
    } finally {
      await beta.close();
      await alpha.close();
    }
  },
  30_000,
);

integrationTest(
  "integration: attach recovers only matching device notes when project config breaks",
  async () => {
    const h = await openHarness(["memory"]);
    try {
      for (const [level, scope, text] of [
        ["device", "general", "shared heron"],
        ["device", "elsewhere", "foreign heron"],
        ["project", "general", "local heron"],
      ]) {
        done(
          await h.call("memory.add", { level, scope, text, tags: ["on:bird"] }),
        );
      }
      const input = { labels: ["bird"] };
      const options = localCall(h.assembly);
      const attach = async () =>
        (
          await runCli(
            h.assembly.catalog,
            ["memory", "attach", "--input", JSON.stringify(input)],
            options,
          )
        ).envelope;
      const healthy = done(await attach()) as Attached;
      expect(healthy.text.text).toContain("local heron");
      expect(healthy.receipt.selected).toHaveLength(2);
      writeFileSync(join(h.root, ".forge/config.yaml"), "blocks: [");
      const cli = await attach();
      const recovered = done(cli) as Attached;
      expect(recovered.text.text).toContain("shared heron");
      expect(recovered.receipt.selected).toHaveLength(1);
      expect(JSON.stringify(cli)).not.toMatch(
        /foreign heron|local heron|project\/note-/,
      );
      expect(cli.warnings).toMatchObject([
        { code: "PROJECT_CONFIG_UNAVAILABLE" },
      ]);
      const mcp = createMcpHandlers(h.assembly.catalog, {}, options);
      expect(await mcp.callTool("memory_attach", input)).toEqual(cli);
    } finally {
      await h.close();
    }
  },
  30_000,
);

integrationTest(
  "integration: other device reads recover without granting project access",
  async () => {
    const h = await openHarness(["memory"]);
    try {
      writeFileSync(join(h.root, ".forge/config.yaml"), "blocks: [");
      for (const op of ["memory.list", "memory.export", "memory.proposals"]) {
        const input = op === "memory.proposals" ? {} : { level: "device" };
        expect(await h.call(op, input)).toMatchObject({
          ok: true,
          warnings: [{ code: "PROJECT_CONFIG_UNAVAILABLE" }],
        });
        if (op !== "memory.proposals")
          expect((await h.call(op, { level: "project" })).ok).toBe(false);
      }
    } finally {
      await h.close();
    }
  },
  30_000,
);

integrationTest(
  "integration: first maximum-size add note survives JSON escaping and later asked overflow",
  async () => {
    const h = await openHarness(["memory"]);
    try {
      const text = "\u0000".repeat(8000);
      expect(
        blockSchema("memory", "add.input.json")({ text, level: "device" }),
      ).toEqual([]);
      await restore(h, 33, (index) => (index === 0 ? text : "x".repeat(8000)));
      const ids = Array.from({ length: 33 }, (_, i) => `device/note-${i + 1}`);
      const result = done(await h.call("memory.attach", { ids })) as {
        text: { text: string };
        receipt: Receipt;
      };
      expect(result.receipt.selected[0]?.id).toBe(ids[0]);
      expect(result.text.text).toContain(text);
      expect(
        result.receipt.warnings.some(
          (warning) => warning.code === "ATTACH_OVER_BUDGET",
        ),
      ).toBe(true);
      expect(result.receipt.omittedCount).toBeGreaterThan(0);
      expect(
        result.receipt.omitted.every(
          (note) => note.reason === "response-limit",
        ),
      ).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(196_608);
    } finally {
      await h.close();
    }
  },
  30_000,
);

integrationTest(
  "integration: an oversized restored note returns ok with an omission and the full-read command",
  async () => {
    const h = await openHarness(["memory"]);
    try {
      const text = "x".repeat(262_144);
      await restore(h, 1, text);
      const result = done(
        await h.call("memory.attach", { ids: ["device/note-1"] }),
      ) as { text: { text: string }; receipt: Receipt };
      expect(result.text.text).toBe("");
      expect(result.receipt.selected).toEqual([]);
      expect(result.receipt.omitted).toEqual([
        {
          id: "device/note-1",
          revision: 1,
          scope: "general",
          reason: "response-limit",
        },
      ]);
      expect(result.receipt.omittedCount).toBe(1);
      expect(result.receipt.warnings).toContainEqual({
        code: "ATTACH_RESPONSE_LIMIT",
        message:
          "1 asked note exceeded the response limit; request them again in another call. Read an individually oversized note in full with forge memory show device/note-1.",
      });
      const shown = done(
        await h.call("memory.show", { id: "device/note-1" }),
      ) as { note: { text: { text: string } } };
      expect(shown.note.text.text).toBe(text);
    } finally {
      await h.close();
    }
  },
  30_000,
);

integrationTest(
  "integration: attach returns ok with 50 omission details and the true total",
  async () => {
    const h = await openHarness(["memory"]);
    try {
      await restore(h, 100, "x".repeat(400));
      const result = done(
        await h.call("memory.attach", { labels: ["memory"] }),
      ) as { receipt: Receipt };
      expect(result.receipt.omitted).toHaveLength(50);
      expect(result.receipt.omittedCount).toBe(
        100 - result.receipt.selected.length,
      );
      expect(result.receipt.omitted.map((note) => note.id)).toEqual(
        Array.from(
          { length: 50 },
          (_, i) => `device/note-${result.receipt.selected.length + i + 1}`,
        ),
      );
    } finally {
      await h.close();
    }
  },
  30_000,
);

integrationTest(
  "integration: attach returns large asked notes and response-limit omissions through the runtime",
  async () => {
    const h = await openHarness(["memory"]);
    try {
      await restore(h, 33, "x".repeat(8000));
      const ids = Array.from({ length: 33 }, (_, i) => `device/note-${i + 1}`);
      const result = done(await h.call("memory.attach", { ids })) as {
        text: { text: string };
        receipt: Receipt;
      };
      const count = result.receipt.selected.length;
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(33);
      expect(result.receipt.selected.map((note) => note.id)).toEqual(
        ids.slice(0, count),
      );
      expect(result.receipt.omitted).toMatchObject(
        ids.slice(count).map((id) => ({ id, reason: "response-limit" })),
      );
      expect(result.receipt.omittedCount).toBe(33 - count);
      expect(result.receipt.warnings).toContainEqual({
        code: "ATTACH_RESPONSE_LIMIT",
        message: `${33 - count} asked notes exceeded the response limit; request them again in another call.`,
      });
      expect(result.text.text).toContain("x".repeat(8000));
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(1_048_576);
      const next = done(
        await h.call("memory.attach", { ids: ids.slice(count) }),
      ) as { receipt: Receipt };
      expect(next.receipt.selected[0]?.id).toBe(ids[count]);
    } finally {
      await h.close();
    }
  },
  30_000,
);
