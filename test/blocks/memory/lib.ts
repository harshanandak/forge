import { spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { relay } from "../../fixtures/owner-approval.ts";
import {
  claimsOwner,
  relayedMemoryInput,
} from "../../fixtures/owner-approval.mjs";

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";
import { dirname, join, resolve } from "node:path";
import { LocalState } from "../../../src/assembly/state.ts";
import {
  createAssembly,
  type Assembly,
  type AssemblyOptions,
} from "../../../src/assembly/index.ts";
import { ForgeFailure } from "../../../src/contract/author.ts";
import {
  SchemaRegistry,
  type SchemaObject,
} from "../../../src/contract/schema.ts";
import type {
  BatchEntry,
  BatchOptions,
  ExtendedStateClient,
  HistoryOptions,
  PutOptions,
  RangeOptions,
} from "../../../src/ports/state.ts";
import type { StoreLevels } from "../../../src/assembly/levels.ts";
import type {
  Actor,
  AmbientContext,
  ResultEnvelope,
  StateRecord,
} from "../../../src/generated/types.ts";

export async function memoryTimings(run: () => Promise<void>) {
  const durations: string[] = [];
  const exec = Object.getOwnPropertyDescriptor(Database.prototype, "exec")
    ?.value as Database["exec"];
  const spy = spyOn(Database.prototype, "exec").mockImplementation(function (
    this: Database,
    ...args: Parameters<typeof exec>
  ) {
    const started = performance.now();
    try {
      return exec.apply(this, args);
    } finally {
      durations.push(
        `${args[0].split(/\s/)[0]}=${(performance.now() - started).toFixed(1)}ms`,
      );
    }
  });
  try {
    await run();
  } catch (cause) {
    throw new Error(
      `${String(cause)}; SQLite operations: ${durations.join(", ")}`,
      { cause },
    );
  } finally {
    spy.mockRestore();
  }
}

const repo = resolve(import.meta.dirname, "../../..");
const transpiler = new Bun.Transpiler({ loader: "ts" });
async function bundleModule(relPath: string): Promise<string> {
  const path = join(repo, relPath);
  const result = await Bun.build({
    entrypoints: [path],
    format: "cjs",
  });
  if (!result.success || result.outputs.length !== 1)
    throw new AggregateError(result.logs, `Could not bundle ${path}`);
  const code = await result.outputs[0]!.text();
  if (new Bun.Transpiler({ loader: "js" }).scan(code).imports.length !== 0)
    throw new Error(`${path} must be self-contained`);
  return `(() => { const module = { exports: {} }; const exports = module.exports;\n${code}\nreturn module.exports; })()`;
}
const prEvidenceBundle = await bundleModule("src/blocks/memory/pr-evidence.ts");
const snapshotRevBundle = await bundleModule("src/contract/snapshot-rev.ts");
function inlineRequires(code: string): string {
  return code
    .replace('require("./pr-evidence.ts")', () => prEvidenceBundle)
    .replace(
      'require("../../contract/snapshot-rev.ts")',
      () => snapshotRevBundle,
    );
}

export type BlockName = "memory";
export const ownerApproval = {
  by: "owner",
  quote: "Confirmed by owner in conversation",
} as const;

/**
 * Add a note and, as the owner would, accept it: an owner-tagged note starts proposed and is
 * served as a rule only after memory.accept. Works with a direct entry call.
 */
export async function accepted<T extends { id: string }>(
  call: (op: string, input: object) => unknown,
  input: object,
): Promise<T> {
  const added = (await call("memory.add", input)) as T;
  await call("memory.accept", {
    items: await decisionItems(call, [added.id]),
    approval: ownerApproval,
  });
  return added;
}

interface Shown {
  note: {
    status?: string;
    revision: number;
    scope?: string;
    tags?: string[];
    text: { text: string };
    proposal?: { scope?: string; text: { text: string }; tags?: string[] };
  };
}
const OWNER_TAGS = ["rule", "preference", "decision"];
/** What the owner is shown for a proposal: its note revision and the text that would be served. */
export function decisionItem(id: string, shown: Shown) {
  const { proposal, tags } = shown.note;
  const removedOwnerTags = (tags ?? []).filter(
    (tag) =>
      OWNER_TAGS.includes(tag) &&
      proposal?.tags !== undefined &&
      !proposal.tags.includes(tag),
  );
  const changedScope =
    shown.note.status === undefined &&
    proposal !== undefined &&
    proposal.scope !== shown.note.scope
      ? { changedScope: proposal.scope ?? null }
      : {};
  return {
    id,
    revision: shown.note.revision,
    text: (proposal ?? shown.note).text.text,
    ...(removedOwnerTags.length === 0 ? {} : { removedOwnerTags }),
    ...changedScope,
  };
}
/** The items memory.accept and memory.reject bind the owner's approval to, read with a direct call. */
export async function decisionItems(
  call: (op: string, input: object) => unknown,
  ids: readonly string[],
) {
  return Promise.all(
    ids.map(async (id) =>
      decisionItem(id, (await call("memory.show", { id })) as Shown),
    ),
  );
}

interface StagedBlockCache {
  readonly files: readonly { readonly rel: string; readonly bytes: Buffer }[];
  readonly entryCjs: string;
}
const stagedBlockCache = new Map<BlockName, StagedBlockCache>();
function loadStagedBlock(name: BlockName): StagedBlockCache {
  const cached = stagedBlockCache.get(name);
  if (cached !== undefined) return cached;
  const sourceRoot = join(repo, "src/blocks", name);
  const files: { rel: string; bytes: Buffer }[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile() && !entry.name.endsWith(".cts"))
        files.push({ rel, bytes: readFileSync(full) });
    }
  };
  walk(sourceRoot, "");
  const source = readFileSync(join(sourceRoot, "index.cts"), "utf8");
  const built: StagedBlockCache = {
    files,
    entryCjs: inlineRequires(transpiler.transformSync(source)),
  };
  stagedBlockCache.set(name, built);
  return built;
}

/** Copy a block and emit its entry the way the build does, so the block runs as captured bytes. */
export function stageBlock(name: BlockName, into: string): string {
  const target = join(into, name);
  const cached = loadStagedBlock(name);
  mkdirSync(target, { recursive: true });
  for (const file of cached.files) {
    const dest = join(target, file.rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, file.bytes);
  }
  writeFileSync(join(target, "index.cjs"), cached.entryCjs);
  return target;
}

type Handler = (args: {
  input: unknown;
  config?: unknown;
  services: unknown;
  deadline?: number;
}) => unknown;
/** A handler that may return a Promise; tests await every call. */
export type Entry = Record<string, Handler>;

/** The block's handlers, loaded the way the runtime evaluates the entry, for fault-injection tests. */
export function loadEntry(
  name: BlockName,
  without?:
    | { readonly from: string; readonly to: string }
    | readonly { readonly from: string; readonly to: string }[],
  globals: Record<string, unknown> = {},
  /** Another version of the block's entry source, for upgrade tests. */
  sourceOverride?: string,
): Record<string, Handler> {
  let source =
    sourceOverride ??
    readFileSync(join(repo, "src/blocks", name, "index.cts"), "utf8");
  for (const fix of without === undefined
    ? []
    : "from" in without
      ? [without]
      : without) {
    if (!source.includes(fix.from)) throw new Error("fix to remove not found");
    source = source.replace(fix.from, fix.to);
  }

  const module = { exports: {} as Record<string, Handler> };
  const wrapped = runInNewContext(
    `(function (module, exports) {${inlineRequires(transpiler.transformSync(source))}
})`,
    {
      // The runtime gives every block this way to refuse with a typed error.
      fail(code: string, message: string): never {
        throw new ForgeFailure({ code, message, retry: "never" });
      },
      ...globals,
    },
  ) as (module: unknown, exports: unknown) => void;
  wrapped(module, module.exports);
  const restore = module.exports["memory.restore"];
  if (restore)
    module.exports["memory.restore"] = (args) =>
      restore({
        ...args,
        services: { crypto: { randomUUID }, ...(args.services as object) },
      });
  const search = module.exports["memory.search"];
  if (search)
    module.exports["memory.search"] = (args) =>
      search({
        ...args,
        services: {
          crypto: {
            randomUUID,
            sha256: (text: string) =>
              createHash("sha256").update(text).digest("hex"),
          },
          ...(args.services as object),
        },
      });
  return module.exports;
}

export interface CallOptions {
  readonly caller?: "agent" | "human";
  readonly context?: AmbientContext;
  readonly dryRun?: boolean;
}
export interface Harness {
  readonly assembly: Assembly;
  readonly root: string;
  readonly deviceRoot: string;
  readonly work: string;
  /** Call with the full local context (project and device). */
  call(
    op: string,
    input: unknown,
    options?: CallOptions,
  ): Promise<ResultEnvelope>;
  invoke: Harness["call"];
  /** Only an actor and the device: what a host with no project supplies. */
  deviceOnly(): AmbientContext;
  close(): Promise<void>;
}

export async function stateRows(path: string, namespace: string) {
  const state = new LocalState(path);
  try {
    return (await state.open(false))?.list(namespace) ?? [];
  } finally {
    await state.close();
  }
}

export const approvalRows = (h: Harness) =>
  stateRows(join(h.deviceRoot, "trust.sqlite"), "forge/core-approvals");

export async function pendingItem(
  h: Harness,
  text = "Keep the pending rule",
  level = "device",
) {
  const input = { level, text, tags: ["rule"] };
  const note = done(await h.call("memory.add", input)) as Shown & {
    id: string;
  };
  return decisionItem(note.id, note);
}

const human: Actor = { kind: "human", id: "tester" };
const agent: Actor = { kind: "agent", id: "agent-one" };

export function done(result: ResultEnvelope): unknown {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.result;
}

const effects: Record<BlockName, string[]> = {
  memory: ["memory:write", "decision:write"],
};

/** Build an assembly in temp folders, add the blocks by path, and admit and grant them as a human. */
export async function openHarness(
  blocks: readonly BlockName[],
  settings: Readonly<Record<string, unknown>> = {},
  /** A second project on the same device shares the first one's device folder. */
  place: {
    readonly deviceRoot?: string;
    readonly project?: string;
    readonly terminal?: AssemblyOptions["terminal"];
    readonly grants?: readonly string[];
  } = {},
): Promise<Harness> {
  const work = mkdtempSync(join(tmpdir(), "forge-l8-"));
  const root = join(work, place.project ?? "project");
  const deviceRoot = place.deviceRoot ?? join(work, "device");
  let assembly: Assembly | undefined;
  try {
    mkdirSync(root);
    const opened = await createAssembly({
      root,
      deviceRoot,
      ...(place.terminal === undefined ? {} : { terminal: place.terminal }),
    });
    assembly = opened;
    let counter = 0;
    const ambient = (actor: Actor): AmbientContext => ({
      actor,
      project: { id: opened.root, root: opened.root },
      device: { id: opened.deviceRoot },
    });
    async function invoke(
      op: string,
      input: unknown,
      options: CallOptions = {},
    ): Promise<ResultEnvelope> {
      counter += 1;
      const caller = options.caller ?? "human";
      return opened.catalog.invoke({
        schemaVersion: "forge.invocation/1",
        requestId: `l8-${counter}`,
        op,
        input,
        caller,
        context: options.context ?? ambient(caller === "human" ? human : agent),
        ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
      });
    }
    async function call(
      op: string,
      input: unknown,
      options: CallOptions = {},
    ): Promise<ResultEnvelope> {
      const first = await invoke(op, input, options);
      return !first.ok &&
        first.error.code === "APPROVAL_REQUIRED" &&
        claimsOwner(op, input)
        ? invoke(
            op,
            relayedMemoryInput(input as { approval?: unknown }, first, {
              harness: "fixture",
              thread: "fixture",
            }),
            options,
          )
        : first;
    }
    const stage = join(root, "blocks");
    mkdirSync(stage);
    for (const name of blocks) {
      stageBlock(name, stage);
      const added = await call("block.add", { path: `./blocks/${name}` });
      const { digest } = done(added) as { digest: string };
      done(await relay(call, "block.admit", { digest }));
      const grant = { digest, effects: place.grants ?? effects[name] };
      done(await relay(call, "config.grant", grant));
    }
    const settingEntries = Object.entries(settings);
    if (settingEntries.length > 0) {
      const shown = done(await call("config.show", {})) as { revision: string };
      done(
        await call("config.apply", {
          patch: settingEntries.map(([path, value]) => ({
            op: "set",
            path,
            value,
          })),
          expectRevision: shown.revision,
        }),
      );
    }
    return {
      assembly: opened,
      root,
      deviceRoot,
      work,
      call,
      invoke,
      deviceOnly: () => ({ actor: agent, device: { id: opened.deviceRoot } }),
      async close() {
        await opened.close();
        rmSync(work, { recursive: true, force: true });
      },
    };
  } catch (error) {
    try {
      await assembly?.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    throw error;
  }
}

/** Validate a value against one of a block's own schema files, as the runtime does. */
export function blockSchema(
  block: BlockName,
  file: string,
  references: readonly string[] = [],
): (value: unknown) => string[] {
  const base = `https://block.test/${block}/schemas/`;
  const load = (name: string): SchemaObject => ({
    ...(JSON.parse(
      readFileSync(join(repo, "src/blocks", block, "schemas", name), "utf8"),
    ) as SchemaObject),
    $id: `${base}${name}`,
  });
  const registry = new SchemaRegistry([
    load("defs.json"),
    ...references.map(load),
    load(file),
  ]);
  return (value) =>
    registry
      .validate(`${base}${file}`, value)
      .map(
        (problem) => `${problem.pointer} ${problem.keyword} ${problem.message}`,
      );
}

export interface Counts {
  get: number;
  put: number;
  putMany: number;
  puttedRecords: number;
  list: number;
  listedRecords: number;
  events: number;
  history: number;
}
/** An in-memory state client that counts what the block asks of it. */
export function memoryState(
  /** Runs once, just before the first write: another writer lands first. */
  beforeFirstWrite?: (records: Map<string, StateRecord>) => void,
  levels: Partial<StoreLevels> = {},
): ExtendedStateClient &
  StoreLevels & {
    readonly counts: Counts;
    count(prefix: string): number;
    maxNumber(prefix: string): number;
  } {
  const records = new Map<string, StateRecord>();
  let raced = beforeFirstWrite === undefined;
  const race = () => {
    if (raced) return;
    raced = true;
    beforeFirstWrite?.(records);
  };
  const counts: Counts = {
    get: 0,
    put: 0,
    putMany: 0,
    puttedRecords: 0,
    list: 0,
    listedRecords: 0,
    events: 0,
    history: 0,
  };
  function write(key: string, value: unknown, expectRevision: number) {
    const revision = (records.get(key)?.revision ?? 0) + 1;
    if (revision - 1 !== expectRevision)
      throw new ForgeFailure({
        code: "REVISION_CONFLICT",
        message: "stale",
        retry: "reconcile_first",
      });
    const record = {
      namespace: "forge/memory",
      key,
      revision,
      value,
      updatedAt: "2026-10-18T00:00:00Z",
      updatedBy: { kind: "agent", id: "a" },
    } as StateRecord;
    records.set(key, record);
    return record;
  }
  return {
    caller: "agent",
    inProject: false,
    project: () => Promise.resolve(undefined),
    peer: (ref: string) => Promise.resolve({ status: "not_found", ref }),
    ...levels,
    counts,
    get(key) {
      counts.get += 1;
      return records.get(key);
    },
    list(prefix = "") {
      const found = [...records.values()].filter((record) =>
        record.key.startsWith(prefix),
      );
      counts.list += 1;
      counts.listedRecords += found.length;
      return found;
    },
    count: (prefix: string) =>
      [...records.keys()].filter((key) => key.startsWith(prefix)).length,
    maxNumber: (prefix: string) =>
      [...records.keys()]
        .filter((key) => key.startsWith(prefix))
        .reduce(
          (max, key) => Math.max(max, Number(/\d+$/.exec(key)?.[0] ?? 0)),
          0,
        ),
    listRange(options: RangeOptions) {
      const found = [...records.values()]
        .filter(
          (record) =>
            (options.from === undefined || record.key >= options.from) &&
            (options.to === undefined || record.key < options.to),
        )
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      if (options.descending === true) found.reverse();
      const page = found.slice(0, options.limit);
      counts.list += 1;
      counts.listedRecords += page.length;
      return page;
    },
    events() {
      counts.events += 1;
      return [];
    },
    history(_options: HistoryOptions) {
      counts.history += 1;
      return [];
    },
    put(key, value, options: PutOptions) {
      race();
      counts.put += 1;
      counts.puttedRecords += 1;
      return write(key, value, options.expectRevision);
    },
    putMany(entries: readonly BatchEntry[], options?: BatchOptions) {
      race();
      counts.putMany += 1;
      counts.puttedRecords += entries.length;
      const before = new Map(records);
      try {
        // Like the real store, a read-set key at another revision fails the whole batch.
        for (const read of options?.readSet ?? [])
          if ((records.get(read.key)?.revision ?? 0) !== read.expectRevision)
            throw new ForgeFailure({
              code: "REVISION_CONFLICT",
              message: "stale read",
              retry: "reconcile_first",
            });
        return entries.map((entry) =>
          write(entry.key, entry.value, entry.expectRevision),
        );
      } catch (error) {
        records.clear();
        for (const [key, record] of before) records.set(key, record);
        throw error;
      }
    },
  };
}
