import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { LocalState } from "../../../src/assembly/state.ts";
import { localCall } from "../../../src/assembly/index.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { runCommand } from "../../../src/surface/command.ts";
import { attendedSession } from "../../support/attended-session.ts";
import { done, openHarness, type Harness } from "./lib.ts";

setDefaultTimeout(30_000);

async function seedPendingEdit(
  h: Harness,
  id: string,
  proposal: { text: string; validTo?: string; links?: string[] },
) {
  const state = new LocalState(join(h.deviceRoot, "records.sqlite"));
  try {
    const owner = (await state.open(true))!;
    const key = "note/" + id.split("-").at(-1)!.padStart(9, "0");
    const row = owner.get("forge/memory", key)!;
    const note = row.value as { scope?: string; tags: string[] };
    owner.put(
      "forge/memory",
      key,
      {
        ...note,
        proposal: {
          text: proposal.text,
          scope: note.scope,
          ...(proposal.validTo === undefined
            ? {}
            : { validTo: proposal.validTo }),
          tags: note.tags,
          links: proposal.links ?? [],
          at: row.updatedAt,
        },
      },
      row.updatedBy,
      { expectRevision: row.revision },
    );
  } finally {
    await state.close();
  }
}

async function runCli(
  h: Harness,
  op: string,
  input: Record<string, unknown>,
): Promise<ResultEnvelope> {
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let text = "";
  let errorText = "";
  output.on("data", (chunk: Buffer) => {
    text += chunk.toString();
  });
  errorOutput.on("data", (chunk: Buffer) => {
    errorText += chunk.toString();
  });
  const exitCode = await runCommand(
    [...op.split("."), "--input", JSON.stringify(input)],
    {
      catalog: h.assembly.catalog,
      version: "0.0.0",
      call: localCall(h.assembly),
      output,
      errorOutput,
    },
  );
  output.end();
  errorOutput.end();
  const envelope = JSON.parse(text) as ResultEnvelope;
  expect(exitCode, text + errorText).toBe(envelope.ok ? 0 : 1);
  return envelope;
}

interface Note {
  id: string;
  text: { text: string };
  tags: string[];
  validTo?: string;
  links: string[];
  proposal?: { text: { text: string } };
  createdAt: string;
  revision: number;
  versions: unknown[];
}

for (const route of ["cli", "mcp"] as const)
  test(`${route}: a newer saved edit splits an older waiting edit`, async () => {
    using _session = attendedSession();
    const h = await openHarness(["memory"]);
    try {
      const handlers =
        route === "mcp"
          ? createMcpHandlers(
              h.assembly.catalog,
              { budget: 100 },
              localCall(h.assembly),
            )
          : undefined;
      const send = (
        op: string,
        input: Record<string, unknown>,
      ): Promise<ResultEnvelope> =>
        route === "mcp"
          ? handlers!.callTool(op.replace(".", "_"), input).then((result) => {
              if (result === undefined)
                throw new Error(`Missing MCP operation ${op}`);
              return result;
            })
          : runCli(h, op, input);
      const added = done(
        await send("memory.add", {
          level: "device",
          text: "accepted alpha",
          tags: ["preference"],
          validTo: "2099-01-01T00:00:00.000Z",
          links: ["device/note-999"],
        }),
      ) as { id: string; note: Note };
      const id = added.id;
      await seedPendingEdit(h, id, {
        text: "waiting beta",
        validTo: "2098-01-01T00:00:00.000Z",
        links: ["device/note-888"],
      });
      const before = (done(await send("memory.show", { id })) as { note: Note })
        .note;
      expect(before.proposal?.text.text).toBe("waiting beta");
      expect(
        (
          done(await send("memory.search", { query: "beta" })) as {
            hits: { id: string }[];
          }
        ).hits.map((hit) => hit.id),
      ).toEqual([id]);
      const oldItem = {
        id,
        revision: before.revision,
        text: "waiting beta",
      };
      const updated = done(
        await send("memory.add", {
          id,
          expectRevision: before.revision,
          text: "newer gamma",
        }),
      ) as { status: string; note: Note };
      expect(updated).toMatchObject({
        status: "updated",
        note: {
          text: { text: "newer gamma" },
          tags: ["preference"],
          validTo: "2099-01-01T00:00:00.000Z",
          links: ["device/note-999"],
        },
      });
      expect(updated.note.proposal).toBeUndefined();
      const shown = (done(await send("memory.show", { id })) as { note: Note })
        .note;
      expect(shown.createdAt).toBe(before.createdAt);
      expect(shown.versions.length).toBe(before.versions.length + 1);
      expect(shown.proposal).toBeUndefined();
      const accepted = await send("memory.accept", {
        items: [oldItem],
        approval: { by: "owner", quote: "Accept the old edit" },
      });
      expect(accepted).toMatchObject({
        ok: false,
        status: "FAIL",
        error: { code: "PROPOSAL_CHANGED" },
      });
      const after = (done(await send("memory.show", { id })) as { note: Note })
        .note;
      expect(after.text.text).toBe("newer gamma");
      expect(after.createdAt).toBe(before.createdAt);
      expect(
        (
          done(await send("memory.search", { query: "beta" })) as {
            hits: unknown[];
          }
        ).hits,
      ).toMatchObject([{ id: "device/note-2" }]);
      expect(
        done(await send("memory.show", { id: "device/note-2" })),
      ).toMatchObject({
        note: {
          from: id,
          status: "proposed",
          text: { text: "waiting beta" },
          links: ["device/note-888"],
          validTo: "2098-01-01T00:00:00.000Z",
        },
      });
      expect(
        (
          done(await send("memory.search", { query: "gamma" })) as {
            hits: { id: string }[];
          }
        ).hits.map((hit) => hit.id),
      ).toEqual([id]);
    } finally {
      await h.close();
    }
  });

for (const route of ["cli", "mcp"] as const)
  test(`${route}: a validTo-only saved edit splits an older waiting edit`, async () => {
    using _session = attendedSession();
    const h = await openHarness(["memory"]);
    try {
      const handlers =
        route === "mcp"
          ? createMcpHandlers(
              h.assembly.catalog,
              { budget: 100 },
              localCall(h.assembly),
            )
          : undefined;
      const send = (
        op: string,
        input: Record<string, unknown>,
      ): Promise<ResultEnvelope> =>
        route === "mcp"
          ? handlers!.callTool(op.replace(".", "_"), input).then((result) => {
              if (result === undefined)
                throw new Error(`Missing MCP operation ${op}`);
              return result;
            })
          : runCli(h, op, input);
      const added = done(
        await send("memory.add", {
          level: "device",
          text: "accepted alpha",
          tags: ["preference"],
          validTo: "2099-01-01T00:00:00.000Z",
          links: ["device/note-999"],
        }),
      ) as { id: string; note: Note };
      const id = added.id;
      await seedPendingEdit(h, id, {
        text: "waiting beta",
        validTo: "2098-01-01T00:00:00.000Z",
        links: ["device/note-888"],
      });
      const before = (done(await send("memory.show", { id })) as { note: Note })
        .note;
      expect(before.proposal?.text.text).toBe("waiting beta");
      const oldItem = {
        id,
        revision: before.revision,
        text: "waiting beta",
      };
      const updated = done(
        await send("memory.add", {
          id,
          expectRevision: before.revision,
          validTo: "2097-01-01T00:00:00.000Z",
        }),
      ) as { status: string; note: Note };
      expect(updated).toMatchObject({
        status: "updated",
        note: {
          text: { text: "accepted alpha" },
          tags: ["preference"],
          validTo: "2097-01-01T00:00:00.000Z",
          links: ["device/note-999"],
        },
      });
      expect(updated.note.proposal).toBeUndefined();
      const shown = (done(await send("memory.show", { id })) as { note: Note })
        .note;
      expect(shown.createdAt).toBe(before.createdAt);
      expect(shown.versions.length).toBe(before.versions.length);
      expect(shown.proposal).toBeUndefined();
      const accepted = await send("memory.accept", {
        items: [oldItem],
        approval: { by: "owner", quote: "Accept the old edit" },
      });
      expect(accepted).toMatchObject({
        ok: false,
        status: "FAIL",
        error: { code: "PROPOSAL_CHANGED" },
      });
      const after = (done(await send("memory.show", { id })) as { note: Note })
        .note;
      expect(after.text.text).toBe("accepted alpha");
      expect(after.validTo).toBe("2097-01-01T00:00:00.000Z");
      expect(
        (
          done(await send("memory.search", { query: "beta" })) as {
            hits: unknown[];
          }
        ).hits,
      ).toMatchObject([{ id: "device/note-2" }]);
      expect(
        done(await send("memory.show", { id: "device/note-2" })),
      ).toMatchObject({
        note: {
          from: id,
          status: "proposed",
          text: { text: "waiting beta" },
          links: ["device/note-888"],
          validTo: "2098-01-01T00:00:00.000Z",
        },
      });
    } finally {
      await h.close();
    }
  });
