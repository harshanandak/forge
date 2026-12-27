import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import { LocalState } from "../../src/assembly/state.ts";
import type { BlockSource, ResultEnvelope } from "../../src/generated/types.ts";
import { relay } from "../fixtures/owner-approval.ts";
import { withoutAgentEnv } from "../support/agent-env.ts";

export const ID = "acme/notes";
export const NOTES = "forge/core-block-sources";
export const ONE = "11111111-1111-4111-8111-111111111111";
export const TWO = "22222222-2222-4222-8222-222222222222";
export const A = { package: "notes-a" };
export const B = { package: "notes-b" };
export const FOLDER = { path: "./notes" };
export const human = { kind: "human", id: "test" } as const;

const HANDLER = `const pick = async (services, input) => {
  if (input.peer) return (await services.levels.peer(input.peer)).state;
  if (input.level) return (await services.levels.project()).state;
  return services.state;
};
const save = async ({ input, services }) => {
  const state = await pick(services, input);
  await state.put(input.key, input.text, { expectRevision: (await state.get(input.key))?.revision ?? 0 });
  return input.level ? { id: (await services.levels.project()).identity.id } : {};
};
const read = async ({ input, services }) => {
  const state = await pick(services, input);
  const value = async () => (await state.get(input.key))?.value ?? null;
  let found = await value();
  while (input.wait && found === null) found = await value();
  return { value: found };
};
module.exports = OPS;
`;

export interface BlockOptions {
  readonly contexts?: readonly ("project" | "device")[];
  readonly state?: string;
  readonly levels?: string;
  readonly mark?: string;
  readonly shared?: boolean;
}

export function writeBlock(folder: string, options: BlockOptions = {}) {
  mkdirSync(folder, { recursive: true });
  const json = (name: string, value: unknown) =>
    writeFileSync(join(folder, name), JSON.stringify(value));
  const ops = (options.contexts ?? ["project"]).flatMap((context) =>
    ["save", "read"].map((verb) => ({
      name: `notes.${verb}${context === "device" ? "-device" : ""}`,
      verb,
      context,
    })),
  );
  json("forge.block.json", {
    schemaVersion: "forge.block/1",
    id: ID,
    version: "1.0.0",
    authorAbi: "forge.author/v2",
    profile: "trusted-action/v2",
    entry: "index.cjs",
    docs: "docs.json",
    requires: [
      { slot: "state", interface: options.state ?? "forge.state@1" },
      ...(options.levels
        ? [{ slot: "levels", interface: options.levels }]
        : []),
    ],
    ...(options.shared && {
      distribution: {
        schemaVersion: "forge.distribution/1",
        manifest: { publish: true },
        state: { scope: "project", protection: "standard", schema: "any.json" },
      },
    }),
    operations: Object.fromEntries(
      ops.map(({ name, verb, context }) => [
        name,
        {
          input: "any.json",
          output: "any.json",
          context,
          timeoutMs: 10_000,
          effects: verb === "save" ? ["notes:write"] : [],
          idempotent: true,
          callers: ["human", "agent"],
          stability: "stable",
        },
      ]),
    ),
  });
  json("any.json", { type: "object" });
  json("docs.json", {
    operations: Object.fromEntries(
      ops.map(({ name }) => [name, { title: "Notes", summary: "Use notes." }]),
    ),
  });
  const table = ops.map(({ name, verb }) => `${JSON.stringify(name)}: ${verb}`);
  writeFileSync(
    join(folder, "index.cjs"),
    `${HANDLER.replace("OPS", `{ ${table.join(", ")} }`)}// ${options.mark ?? "same"}\n`,
  );
}

export function done(reply: ResultEnvelope) {
  if (!reply.ok) throw new Error(JSON.stringify(reply));
  return reply.result as Record<string, unknown>;
}

export interface Project {
  readonly root: string;
  readonly deviceRoot: string;
  identify(id: string): void;
  use(source: BlockSource | undefined, options?: BlockOptions): void;
  readonly call: (op: string, input?: unknown) => Promise<ResultEnvelope>;
  attended(op: string, input?: unknown): Promise<ResultEnvelope>;
  digest(source: BlockSource): Promise<string>;
  admit(source: BlockSource): Promise<void>;
  confirm(source: BlockSource): Promise<string>;
  grant(source: BlockSource): Promise<void>;
  install(source: BlockSource, options?: BlockOptions): Promise<void>;
}

export function openProject(
  root: string,
  deviceRoot: string,
  id?: string,
): Project {
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  const run = async (op: string, input: unknown, asked?: string[]) => {
    const assembly = await createAssembly({
      root,
      deviceRoot,
      providers: { env: {} },
      terminal: {
        tty: () => ({ stdin: asked !== undefined, stderr: true }),
        confirm: (_op, ask) => {
          asked?.push(ask);
          return Promise.resolve(true);
        },
      },
    });
    try {
      return await assembly.catalog.invoke({
        schemaVersion: "forge.invocation/1",
        requestId: crypto.randomUUID(),
        op,
        input,
        caller: "human",
        context: localContext(assembly, human),
      });
    } finally {
      await assembly.close();
    }
  };
  const project: Project = {
    root,
    deviceRoot,
    identify(value) {
      writeFileSync(
        join(root, ".forge", "project.json"),
        JSON.stringify({ schema: 1, id: value }),
      );
    },
    use(source, options) {
      writeFileSync(
        join(root, ".forge", "config.yaml"),
        JSON.stringify({
          schemaVersion: "forge.config/1",
          blocks: source ? { notes: { source } } : {},
        }),
      );
      if (!source || !options) return;
      if ("package" in source)
        writeBlock(join(root, "node_modules", source.package), options);
      else if ("path" in source) writeBlock(join(root, source.path), options);
    },
    call: (op, input = {}) => run(op, input),
    attended: (op, input = {}) => withoutAgentEnv(() => run(op, input, [])),
    async digest(source) {
      const path = "package" in source ? source.package : "./notes";
      return done(await run("block.check", { path })).digest as string;
    },
    async admit(source) {
      const digest = await project.digest(source);
      done(await relay(project.call, "block.admit", { digest }));
    },
    async confirm(source) {
      const digest = await project.digest(source);
      const asked: string[] = [];
      done(await withoutAgentEnv(() => run("block.admit", { digest }, asked)));
      return asked.join("\n");
    },
    async grant(source) {
      const digest = await project.digest(source);
      const effects = ["notes:write"];
      done(await relay(project.call, "config.grant", { digest, effects }));
    },
    async install(source, options = {}) {
      project.use(source, options);
      await project.admit(source);
      await project.grant(source);
    },
  };
  if (id) project.identify(id);
  project.use(undefined);
  return project;
}

export async function sandbox<T>(
  run: (at: {
    dir: string;
    deviceRoot: string;
    open: (name: string, id?: string) => Project;
  }) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "forge-source-note-"));
  const deviceRoot = join(dir, "device");
  try {
    return await run({
      dir,
      deviceRoot,
      open: (name, id) => openProject(join(dir, name), deviceRoot, id),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function withTrustStore<T>(
  deviceRoot: string,
  run: (owner: NonNullable<Awaited<ReturnType<LocalState["open"]>>>) => T,
): Promise<T> {
  const state = LocalState.deviceTrust(deviceRoot);
  try {
    return run((await state.open(true))!);
  } finally {
    await state.close();
  }
}

export const notes = (deviceRoot: string) =>
  withTrustStore(deviceRoot, (owner) =>
    Object.fromEntries(
      owner
        .list(NOTES)
        .map(({ key, value }) => [
          key,
          (value as { sources: string[] }).sources,
        ]),
    ),
  );

export const forgetNotes = (deviceRoot: string) =>
  withTrustStore(deviceRoot, (owner) => {
    for (const { key, revision } of owner.list(NOTES))
      owner.delete(NOTES, key, human, { expectRevision: revision });
  });

export const storeText = (root: string) =>
  existsSync(join(root, ".forge", "state.sqlite"))
    ? readFileSync(join(root, ".forge", "state.sqlite"))
    : undefined;
