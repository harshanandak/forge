import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import type { DeviceConnection } from "../../../src/assembly/artifact-transfer/connect.ts";
import {
  createAssembly,
  localCall,
  localContext,
} from "../../../src/assembly/index.ts";
import { deviceProjectNamespace } from "../../../src/assembly/state-namespace.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { runCli } from "../../../src/surface/cli.ts";
import { relay } from "../../fixtures/owner-approval.ts";

const block = resolve(import.meta.dirname, "../../../blocks/artifacts");
export const SHARE = "external:share-artifacts-with-devices";
export const FETCH = "external:fetch-artifacts-from-devices";
const own = [
  "artifact:write",
  "artifact-store:read",
  "artifact-store:write",
  "files:read",
  "files:write",
];
export interface Shared {
  artifact: { id: string; name: string; digest: string; mediaType: string };
  created: boolean;
  command: string;
  offers: { id: string; name: string; devices: string[] }[];
  total: number;
}

export async function installedDevice(
  base: string,
  id: string,
  connectDevice?: DeviceConnection,
  effects: readonly string[] = [SHARE, FETCH],
) {
  const root = join(base, "project");
  const deviceRoot = join(base, "device");
  fs.mkdirSync(join(root, ".forge"), { recursive: true, mode: 0o700 });
  execFileSync("git", ["init", "-q", root]);
  const write = (name: string, content: string | Uint8Array) =>
    fs.writeFileSync(join(root, name), content);
  write(".forge/project.json", JSON.stringify({ schema: 1, id }));
  fs.cpSync(block, join(root, "artifacts"), { recursive: true });
  const using = async <T>(
    use: (assembly: Awaited<ReturnType<typeof createAssembly>>) => Promise<T>,
  ) => {
    const assembly = await createAssembly({
      root,
      deviceRoot,
      ...(connectDevice && { connectDevice }),
    });
    try {
      return await use(assembly);
    } finally {
      await assembly.close();
    }
  };
  const call = (caller: "human" | "agent", argv: string[]) =>
    using(async (assembly) => {
      const options = { ...localCall(assembly, false), caller };
      return (await runCli(assembly.catalog, argv, options)).envelope;
    });
  const run = (...argv: string[]) => call("human", argv);
  const ok = async (...argv: string[]) => {
    const envelope = await run(...argv);
    if (!envelope.ok) throw Error(JSON.stringify(envelope));
    return envelope.result as Shared;
  };
  const refused = async (...argv: string[]) => {
    const envelope = await run(...argv);
    if (envelope.ok) throw Error(JSON.stringify(envelope));
    return `${envelope.error.code}: ${envelope.error.message}`;
  };
  const approve = (op: string, input: Record<string, unknown>) =>
    using(async (assembly) => {
      const actor = { kind: "human", id: "fixture" } as const;
      const reply = await relay(
        (name, value) =>
          assembly.catalog.invoke({
            schemaVersion: "forge.invocation/1",
            requestId: randomUUID(),
            op: name,
            input: value,
            caller: "human",
            context: localContext(assembly, actor, "fixture"),
          }),
        op,
        input,
      );
      if (!reply.ok) throw Error(JSON.stringify(reply));
    });
  const { digest } = (await ok("block", "check", "./artifacts")) as unknown as {
    digest: string;
  };
  await ok("block", "add", "./artifacts");
  await approve("block.admit", { digest });
  await approve("config.grant", { digest, effects: [...own, ...effects] });
  const rows = async (
    change?: (row: Record<string, unknown>) => object | undefined,
  ) => {
    const state = LocalState.deviceRecords(deviceRoot);
    try {
      const owner = (await state.open(true))!;
      const space = deviceProjectNamespace("southbrick/artifacts", root);
      return owner.list(space, "artifact:").map(({ key, value, revision }) => {
        const next = change?.(value as Record<string, unknown>);
        if (next)
          owner.put(
            space,
            key,
            next,
            { kind: "human", id: "fixture" },
            { expectRevision: revision },
          );
        return value as Record<string, unknown>;
      });
    } finally {
      await state.close();
    }
  };
  const stored = () =>
    fs
      .readdirSync(deviceRoot)
      .filter((name) => name.startsWith("artifact-store-"))
      .flatMap((name) => fs.readdirSync(join(deviceRoot, name)));
  const read = (name: string) => fs.readFileSync(join(root, name));
  return { deviceRoot, call, run, ok, refused, rows, stored, write, read };
}

export const printed = (command: string): string[] => {
  const [npx, forge, ...argv] = command.split(" ");
  if (npx !== "npx" || forge !== "forge") throw Error(command);
  return argv;
};
