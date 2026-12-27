import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foreground } from "../../../src/assembly/artifact/commands.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import manifest from "../../../src/blocks/artifact/forge.block.json" with { type: "json" };
import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { StateOwner } from "../../../src/core/state/index.ts";
import type {
  ForgeError,
  OperationDeclaration,
} from "../../../src/generated/types.ts";

export type ArtifactOp = keyof typeof manifest.operations;
export const actor = { kind: "human", id: "owner" } as const;

export function workspace() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "forge-artifact-")));
  const deviceRoot = join(base, "device");
  const project = (name: string) => {
    const root = join(base, name);
    mkdirSync(join(root, ".forge"), { recursive: true });
    const id = randomUUID();
    writeFileSync(
      join(root, ".forge/project.json"),
      JSON.stringify({ schema: 1, id }),
    );
    return { root, id };
  };
  const main = project("main");
  return {
    base,
    deviceRoot,
    project,
    ...main,
    file(name: string, content: string | Uint8Array) {
      const path = join(base, name);
      writeFileSync(path, content);
      return path;
    },
    async call(
      op: ArtifactOp,
      input: Record<string, unknown>,
      root = main.root,
      dryRun = false,
    ) {
      const declaration = manifest.operations[op];
      const reply = await foreground.get(op)!(
        {
          schemaVersion: "forge.invocation/1",
          requestId: randomUUID(),
          op,
          input,
          caller: "human",
          context: { actor, project: { id: root } },
          dryRun,
        },
        {
          op,
          blockId: manifest.id,
          declaredOp: op,
          declaration: declaration as unknown as OperationDeclaration,
          inputSchema: JSON.parse(
            readFileSync(
              new URL(
                `../../../src/blocks/artifact/${declaration.input}`,
                import.meta.url,
              ),
              "utf8",
            ),
          ) as Record<string, unknown>,
          docs: { title: op, summary: op },
          admitted: true,
          builtin: true,
        },
        { root, stateRoot: root, manifestRoot: root, deviceRoot },
      );
      if (!reply.ok) throw new ForgeFailure(reply.error);
      return reply.result as Record<string, unknown>;
    },
    async state<T>(run: (owner: StateOwner) => T | Promise<T>): Promise<T> {
      const handle = await LocalState.deviceRecords(deviceRoot).acquire(true);
      try {
        return await run(handle.value!);
      } finally {
        await handle.close();
      }
    },
    close: () => rmSync(base, { recursive: true, force: true }),
  };
}

export async function failure(work: Promise<unknown>): Promise<ForgeError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error;
    throw error;
  }
  throw new Error("Expected a refusal");
}
