import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { done } from "../blocks/memory/lib.ts";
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
interface Audit {
  by: string;
  at: string;
  quote?: { text: string };
  reason?: { text: string };
}
interface Note {
  id: string;
  revision: number;
  createdAt: string;
  text: { text: string };
  approval?: Audit;
  versions: { revision: number; at: string; approval?: Audit }[];
}
function approval(value?: Audit) {
  return value === undefined
    ? undefined
    : {
        by: value.by,
        at: value.at,
        ...(value.quote ? { quote: value.quote.text } : {}),
        ...(value.reason ? { reason: value.reason.text } : {}),
      };
}

for (const route of ["cli", "mcp"] as const)
  test(`integration: ${route} preserves the last approval and retained version trail through both move directions`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-move-approval-"));
    const deviceRoot = join(root, "device");
    mkdirSync(join(root, ".forge"));
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {
          memory: {
            source: { builtin: "forge/memory" },
            config: { scope: "general" },
          },
        },
      }),
    );
    const assembly = await createAssembly({ root, deviceRoot });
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
    const show = async (id: string, revision?: number) =>
      (
        (await call("memory.show", {
          id,
          ...(revision === undefined ? {} : { revision }),
        })) as { note: Note }
      ).note;
    const trail = async (note: Note) => ({
      createdAt: note.createdAt,
      text: note.text.text,
      approval: approval(note.approval),
      versions: await Promise.all(
        note.versions.map(async (version) => ({
          revision: version.revision,
          at: version.at,
          approval: approval(version.approval),
          text: (await show(note.id, version.revision)).text.text,
        })),
      ),
    });
    try {
      let note = (
        (await owner("memory.add", {
          level: "device",
          text: "original protected text",
          tags: ["rule"],
        })) as { note: Note }
      ).note;
      const id = note.id;
      note = (
        (await call("memory.add", {
          id,
          expectRevision: note.revision,
          text: "owner approved revision",
          tags: [],
          approval: { by: "owner", quote: "Remove this rule tag." },
        })) as { note: Note }
      ).note;
      note = (
        (await call("memory.add", {
          id,
          expectRevision: note.revision,
          text: "ordinary subsequent revision",
        })) as { note: Note }
      ).note;
      await call("memory.forget", {
        id,
        approval: { by: "owner", quote: "Forget this note temporarily." },
      });
      await call("memory.forget", {
        id,
        undo: true,
        approval: {
          by: "owner",
          quote: "Restore this note and keep its trail.",
        },
      });
      let expected = await trail(await show(id));
      expect(expected.approval).toMatchObject({
        by: "owner",
        quote: "Restore this note and keep its trail.",
      });
      expect(expected.versions.map((version) => version.text)).toEqual([
        "original protected text",
        "owner approved revision",
        "ordinary subsequent revision",
      ]);
      expect(expected.versions[1]!.approval).toMatchObject({
        by: "owner",
        quote: "Remove this rule tag.",
      });
      expect(expected.versions[2]!.approval).toBeUndefined();
      for (const to of ["project", "device"] as const) {
        const current = await show(note.id);
        const moved = (await call("memory.move", {
          id: current.id,
          expectRevision: current.revision,
          to,
        })) as { to: string };
        note = await show(moved.to);
        expect(await trail(note)).toEqual(expected);
        if (to === "project") {
          note = (
            (await call("memory.add", {
              id: note.id,
              expectRevision: note.revision,
              text: "ordinary edit after move",
            })) as { note: Note }
          ).note;
          const edited = await trail(note);
          expect(edited.text).toBe("ordinary edit after move");
          expect(edited.approval).toEqual(expected.approval);
          expect(edited.versions.slice(0, -1)).toEqual(expected.versions);
          expect(
            new Set(edited.versions.map((version) => version.revision)).size,
          ).toBe(edited.versions.length);
          expect(edited.versions.at(-1)!.revision).toBeGreaterThan(
            Math.max(...expected.versions.map((version) => version.revision)),
          );
          expect(edited.versions.at(-1)!.text).toBe("ordinary edit after move");
          expect(edited.versions.at(-1)!.approval).toBeUndefined();
          expected = edited;
        }
      }
    } finally {
      await assembly.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);
