import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { done } from "../blocks/memory/lib.ts";
import { attendedSession } from "../support/attended-session.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import {
  claimsOwner,
  relayedMemoryInput,
} from "../fixtures/owner-approval.mjs";

const { createAssembly, localCall } = (await import(
  pathToFileURL(resolve("dist/src/assembly/index.js")).href
)) as typeof import("../../src/assembly/index.ts");
const { createMcpHandlers } = (await import(
  pathToFileURL(resolve("dist/src/surface/mcp.js")).href
)) as typeof import("../../src/surface/mcp.ts");
const { runCommand } = (await import(
  pathToFileURL(resolve("dist/src/surface/command.js")).href
)) as typeof import("../../src/surface/command.ts");
interface Note {
  id: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  tags: string[];
  text: { text: string };
  proposal?: { text: { text: string }; tags: string[] };
  versions: {
    revision: number;
    at: string;
    approval?: {
      by: string;
      at: string;
      quote: { kind: string; text: string };
    };
  }[];
}

for (const route of ["cli", "mcp"] as const)
  test(`integration: ${route} exposes durable note dates, rule changes, approval history and decision dates`, async () => {
    using _session = attendedSession();
    const root = mkdtempSync(join(tmpdir(), "forge-memory-times-"));
    const deviceRoot = join(root, "device");
    mkdirSync(join(root, ".forge"));
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {
          memory: {
            source: { builtin: "forge/memory" },
            config: { scope: "general", decisions: { idPattern: "ADR-NNN" } },
          },
        },
      }),
    );
    const assembly = await createAssembly({
      root,
      deviceRoot,
      terminal: {
        tty: () => ({ stdin: true, stderr: true }),
        confirm: () => Promise.resolve(true),
        code: (_ask: string, code: string) => Promise.resolve(code),
      },
    });
    const handlers =
      route === "mcp"
        ? createMcpHandlers(
            assembly.catalog,
            { budget: 100 },
            localCall(assembly),
          )
        : undefined;
    const runCli = async (
      op: string,
      input: Record<string, unknown>,
    ): Promise<ResultEnvelope> => {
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
          catalog: assembly.catalog,
          version: "0.0.0",
          call: localCall(assembly),
          output,
          errorOutput,
        },
      );
      output.end();
      const envelope = JSON.parse(text) as ResultEnvelope;
      expect(exitCode, text + errorText).toBe(envelope.ok ? 0 : 1);
      return envelope;
    };
    const send = async (
      op: string,
      input: Record<string, unknown>,
    ): Promise<ResultEnvelope> => {
      if (route === "mcp") {
        const result = await handlers!.callTool(op.replace(".", "_"), input);
        if (!result) throw new Error(`Missing MCP operation ${op}`);
        return result;
      }
      return runCli(op, input);
    };
    // An owner claim is relayed: Forge asks, then the retry carries its request, quote and source.
    const relay = async (
      send: (
        op: string,
        input: Record<string, unknown>,
      ) => Promise<ResultEnvelope>,
      op: string,
      input: Record<string, unknown> = {},
    ) => {
      const first = await send(op, input);
      return done(
        !first.ok &&
          first.error.code === "APPROVAL_REQUIRED" &&
          claimsOwner(op, input)
          ? await send(
              op,
              relayedMemoryInput(input, first, {
                harness: "fixture",
                thread: "fixture",
              }),
            )
          : first,
      );
    };
    const call = (op: string, input: Record<string, unknown> = {}) =>
      relay(send, op, input);
    const owner = (op: string, input: Record<string, unknown> = {}) =>
      relay(runCli, op, input);
    const add = async (input: Record<string, unknown>) =>
      (await call("memory.add", input)) as { id: string; note: Note };
    const show = async (id: string) =>
      ((await call("memory.show", { id })) as { note: Note }).note;
    const packet = async () =>
      (
        (await call("memory.rules", { notes: true })) as {
          text: { text: string };
        }
      ).text.text;
    try {
      const first = (await owner("memory.add", {
        level: "device",
        text: "dated first rule",
        tags: ["rule"],
      })) as { id: string; note: Note };
      expect(first.note.createdAt).toBeString();
      const accept = async (id: string, note: Note) => {
        const kept = note.proposal?.tags;
        const removedOwnerTags =
          kept === undefined
            ? []
            : note.tags.filter((tag) => tag === "rule" && !kept.includes(tag));
        return done(
          await runCli("memory.accept", {
            items: [
              {
                id,
                revision: note.revision,
                text: (note.proposal ?? note).text.text,
                ...(removedOwnerTags.length === 0 ? {} : { removedOwnerTags }),
              },
            ],
          }),
        );
      };
      await accept(first.id, first.note);
      const created = first.note.createdAt;
      const date = created.slice(0, 10);
      expect(await packet()).toContain(
        `- [general] ${first.id} (created ${date}) dated first rule`,
      );
      for (let n = 0; n < 8; n++) {
        const edit = await add({
          id: first.id,
          expectRevision: (await show(first.id)).revision,
          text: `dated edit ${n}`,
        });
        await accept(first.id, edit.note);
      }
      const note = await show(first.id);
      expect(note.createdAt).toBe(created);
      expect(await call("memory.search", { query: "dated" })).toMatchObject({
        hits: [{ createdAt: created, updatedAt: note.updatedAt }],
      });
      expect(await packet()).toContain(
        `- [general] ${first.id} (created ${date}, updated ${note.updatedAt.slice(0, 10)}) dated edit 7`,
      );
      const second = (await owner("memory.add", {
        level: "device",
        text: "unchanged rule",
        tags: ["rule"],
      })) as { id: string; note: Note };
      await accept(second.id, second.note);
      const secondLine = (await packet())
        .split("\n")
        .find((line) => line.includes(second.id));
      expect(secondLine).toBe(
        `- [general] ${second.id} (created ${second.note.createdAt.slice(0, 10)}) unchanged rule`,
      );
      const approval = {
        by: "owner",
        quote: "Remove the rule tag from this note.",
      };
      const staged = (
        await add({
          id: first.id,
          expectRevision: note.revision,
          text: "approved version",
          tags: [],
          approval,
        })
      ).note;
      expect(staged.tags).toEqual(["rule"]);
      expect(staged.text.text).toBe("dated edit 7");
      await accept(first.id, await show(first.id));
      const approved = await show(first.id);
      const ordinary = (
        await add({
          id: first.id,
          expectRevision: approved.revision,
          text: "ordinary later version",
        })
      ).note;
      const history = (await show(first.id)).versions;
      expect(history.every((version) => typeof version.at === "string")).toBe(
        true,
      );
      expect(
        history.find((version) => version.revision === approved.revision),
      ).toMatchObject({
        approval: {
          by: "owner",
          quote: {
            kind: "untrusted",
            text: "confirm memory.accept (typed at the terminal)",
          },
          at: expect.any(String) as unknown,
        },
      });
      expect(
        history.find((version) => version.revision === ordinary.revision),
      ).not.toHaveProperty("approval");
      await call("decision.propose", {
        title: "Dated choice",
        text: "Adopt the new rule.",
      });
      const proposed = (await call("decision.list")) as {
        decisions: { proposedAt: string }[];
      };
      expect(proposed.decisions[0]?.proposedAt).toBeString();
      await call("decision.adopt", { id: "ADR-001", approval });
      expect(await call("decision.list")).toMatchObject({
        decisions: [
          {
            proposedAt: proposed.decisions[0]!.proposedAt,
            adoptedAt: expect.any(String) as unknown,
            approval: { by: "owner", at: expect.any(String) as unknown },
          },
        ],
      });
    } finally {
      await assembly.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);
