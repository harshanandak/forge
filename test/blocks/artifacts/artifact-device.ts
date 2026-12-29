import { spyOn } from "bun:test";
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
const actor = { kind: "human", id: "fixture" } as const;
export const SHARE = "external:share-artifacts-with-devices";
export const FETCH = "external:fetch-artifacts-from-devices";
const own = [
  "artifact:write",
  "artifact-store:read",
  "artifact-store:write",
  "files:read",
  "files:write",
];
export interface Artifact {
  id: string;
  name: string;
  digest: string;
  size: number;
  classification: string;
  mediaType: string;
}
export interface Shared {
  artifact: Artifact;
  artifacts: Artifact[];
  created: boolean;
  scanned: boolean;
  personalData: boolean;
  notice?: string;
  command: string;
  offers: { id: string; name: string; devices: string[] }[];
  total: number;
}
interface Options {
  readonly id?: string;
  readonly deviceRoot?: string | undefined;
  readonly connectDevice?: DeviceConnection | undefined;
}
type Row = Record<string, unknown>;
type Records = NonNullable<Awaited<ReturnType<LocalState["open"]>>>;
export type ArtifactDevice = ReturnType<typeof artifactDevice>;

export function artifactDevice(
  base: string,
  {
    id = randomUUID(),
    deviceRoot = join(base, "device"),
    connectDevice,
  }: Options = {},
) {
  const root = join(base, "project");
  fs.mkdirSync(join(root, ".forge"), { recursive: true, mode: 0o700 });
  execFileSync("git", ["init", "-q", root]);
  const write = (name: string, content: string | Uint8Array) =>
    fs.writeFileSync(join(root, name), content);
  write(".forge/project.json", JSON.stringify({ schema: 1, id }));
  const requests: string[] = [];
  const offline = Object.assign(
    (url: string | URL | Request) => {
      requests.push(url instanceof Request ? url.url : String(url));
      return Promise.reject(new Error("no network in this test"));
    },
    { preconnect: () => undefined },
  );
  const using = async <T>(
    use: (assembly: Awaited<ReturnType<typeof createAssembly>>) => Promise<T>,
  ) => {
    const network = spyOn(globalThis, "fetch").mockImplementation(offline);
    const assembly = await createAssembly({
      root,
      deviceRoot,
      providers: { cloudLogin: { fetch: offline } },
      ...(connectDevice && { connectDevice }),
    });
    try {
      return await use(assembly);
    } finally {
      await assembly.close();
      network.mockRestore();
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
  const code = async (...argv: string[]) => {
    const envelope = await run(...argv);
    return envelope.ok ? "OK" : envelope.error.code;
  };
  const refused = async (...argv: string[]) => {
    const envelope = await run(...argv);
    if (envelope.ok) throw Error(JSON.stringify(envelope));
    return `${envelope.error.code}: ${envelope.error.message}`;
  };
  const approve = (op: string, input: Row) =>
    using(async (assembly) => {
      const invoke = (name: string, value: unknown) =>
        assembly.catalog.invoke({
          schemaVersion: "forge.invocation/1",
          requestId: randomUUID(),
          op: name,
          input: value,
          caller: "human",
          context: localContext(assembly, actor, "fixture"),
        });
      const reply = await relay(invoke, op, input);
      if (!reply.ok) throw Error(JSON.stringify(reply));
    });
  const install = async (extra: readonly string[] | null = []) => {
    fs.cpSync(block, join(root, "artifacts"), { recursive: true });
    const { digest } = await ok("block", "check", "./artifacts").then(
      (result) => result as unknown as { digest: string },
    );
    await ok("block", "add", "./artifacts");
    await approve("block.admit", { digest });
    if (extra)
      await approve("config.grant", { digest, effects: [...own, ...extra] });
  };
  const records = async <T>(use: (owner: Records, space: string) => T) => {
    const state = LocalState.deviceRecords(deviceRoot);
    try {
      const owner = (await state.open(true))!;
      return use(owner, deviceProjectNamespace("southbrick/artifacts", root));
    } finally {
      await state.close();
    }
  };
  const rows = () =>
    records((owner, space) =>
      owner.list(space, "artifact:").map((row) => row.value as Row),
    );
  const keys = () =>
    records((owner, space) => owner.list(space).map((row) => row.key));
  const edit = (artifact: string, change: (value: object) => object) =>
    records((owner, space) => {
      const { key, value, revision } = owner.get(
        space,
        `artifact:${artifact}`,
      )!;
      const expected = { expectRevision: revision };
      owner.put(space, key, change(value as object), actor, expected);
    });
  const stored = () =>
    fs
      .readdirSync(deviceRoot)
      .filter((name) => name.startsWith("artifact-store-"))
      .flatMap((name) => fs.readdirSync(join(deviceRoot, name)));
  const read = (name: string) => fs.readFileSync(join(root, name));
  return {
    ...{ id, root, deviceRoot, requests, write, read, stored },
    ...{ call, run, ok, code, refused, install, rows, keys, edit },
  };
}

export const printed = (command: string): string[] => {
  const [npx, forge, ...argv] = command.split(" ");
  if (npx !== "npx" || forge !== "forge") throw Error(command);
  return argv;
};
