import { spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { relay } from "../../fixtures/owner-approval.ts";
import {
  claimsOwner,
  relayedMemoryInput,
} from "../../fixtures/owner-approval.mjs";

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { projectFolders } from "../../support/project-temp.ts";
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
import { publishAs, serveShipped } from "../../support/shipped-blocks.ts";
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
const bundleCacheDir = join(tmpdir(), "forge-memory-bundle-cache");
function bundleCacheKey(relPath: string): string {
  const seen = new Set<string>();
  const pending = [join(repo, relPath)];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const entry of transpiler.scan(source).imports) {
      if (!entry.path.startsWith(".")) continue;
      const target = resolve(dirname(file), entry.path);
      if (existsSync(target)) pending.push(target);
    }
  }
  const hash = createHash("sha256");
  hash.update(Bun.revision);
  hash.update("\0cjs\0");
  for (const file of [...seen].sort()) {
    hash.update(file.slice(repo.length));
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}
async function bundleModule(relPath: string): Promise<string> {
  const key = bundleCacheKey(relPath);
  const cachePath = join(bundleCacheDir, `${key}.js`);
  try {
    const cached = readFileSync(cachePath, "utf8");
    if (cached.length > 0) return cached;
  } catch (error) {
    void error;
  }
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
  const wrapped = `(() => { const module = { exports: {} }; const exports = module.exports;\n${code}\nreturn module.exports; })()`;
  const tempPath = join(
    bundleCacheDir,
    `${key}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    mkdirSync(bundleCacheDir, { recursive: true });
    writeFileSync(tempPath, wrapped, "utf8");
    renameSync(tempPath, cachePath);
  } catch {
    try {
      unlinkSync(tempPath);
    } catch (cleanupError) {
      void cleanupError;
    }
  }
  return wrapped;
}
const [
  prEvidenceBundle,
  snapshotRevBundle,
  noteMatchBundle,
  historyBundle,
  validityBundle,
] = await Promise.all([
  bundleModule("src/blocks/memory/pr-evidence.ts"),
  bundleModule("src/contract/snapshot-rev.ts"),
  bundleModule("src/contract/note-match.ts"),
  bundleModule("src/blocks/memory/history.ts"),
  bundleModule("src/blocks/memory/validity.ts"),
]);
function inlineRequires(code: string): string {
  return code
    .replace('require("./pr-evidence.ts")', () => prEvidenceBundle)
    .replace(
      'require("../../contract/snapshot-rev.ts")',
      () => snapshotRevBundle,
    )
    .replace('require("../../contract/note-match.ts")', () => noteMatchBundle)
    .replace('require("./history.ts")', () => historyBundle)
    .replace('require("./validity.ts")', () => validityBundle);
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

/** Copy a block and emit its entry the way the build does, so the block runs as captured bytes. */
export function stageBlock(name: BlockName, into: string): string {
  const target = join(into, name);
  cpSync(join(repo, "src/blocks", name), target, {
    recursive: true,
    filter: (path) => !path.endsWith(".cts"),
  });
  const source = readFileSync(
    join(repo, "src/blocks", name, "index.cts"),
    "utf8",
  );
  writeFileSync(
    join(target, "index.cjs"),
    inlineRequires(transpiler.transformSync(source)),
  );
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
  for (const operation of ["memory.search", "memory.restore"]) {
    const handler = module.exports[operation];
    if (handler)
      module.exports[operation] = (args) =>
        handler({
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
  }
  return module.exports;
}

let stampHandler: Handler | undefined;
export function fixtureRuleStamp(input: {
  text: string;
  tags: string[];
  scope?: string;
  validTo?: string;
}) {
  stampHandler ??= loadEntry("memory", {
    from: "module.exports = {",
    to: "module.exports = { stamp: ({ input }) => ruleStamp(input),",
  }).stamp!;
  return stampHandler({ input, services: {} }) as string;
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

export async function openHarness(
  blocks: readonly BlockName[],
  settings: Readonly<Record<string, unknown>> = {},
  /** A second project on the same device shares the first one's device folder. */
  place: {
    readonly deviceRoot?: string;
    readonly project?: string;
    readonly linkedParent?: boolean;
    readonly terminal?: AssemblyOptions["terminal"];
    readonly providers?: AssemblyOptions["providers"];
  } = {},
): Promise<Harness> {
  const { work, deviceRoot, cleanup } = projectFolders(
    "forge-l8-",
    place.deviceRoot,
  );
  const parent = place.linkedParent ? join(work, "alias") : work;
  const root = join(parent, place.project ?? "project");
  let assembly: Assembly | undefined;
  let release = () => {};
  try {
    if (place.linkedParent) {
      const target = join(work, "projects");
      mkdirSync(target);
      symlinkSync(target, parent, "junction");
    }
    mkdirSync(root);
    release = serveShipped(
      Object.fromEntries(
        blocks.map((name) => [
          `forge/${name}`,
          stageBlock(name, join(work, "builtins")),
        ]),
      ),
    );
    const trust = new LocalState(join(deviceRoot, "trust.sqlite"));
    try {
      await trust.open(true);
    } finally {
      await trust.close();
    }
    const opened = await createAssembly({
      root,
      deviceRoot,
      ...(place.providers && { providers: place.providers }),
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
    for (const [path, value] of [
      ...blocks.map((name) => [
        `/blocks/${name}`,
        { source: { builtin: `forge/${name}` } },
      ]),
      ...Object.entries(settings),
    ] as [string, unknown][]) {
      const shown = done(await call("config.show", {})) as { revision: string };
      done(
        await call("config.apply", {
          patch: [{ op: "set", path: path, value: value }],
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
        try {
          await opened.close();
        } finally {
          release();
        }
        cleanup();
      },
    };
  } catch (error) {
    try {
      await assembly?.close();
    } finally {
      release();
      cleanup();
    }
    throw error;
  }
}

export async function openCopyHarness(
  effects: readonly string[] = ["memory:write", "decision:write"],
  place: Parameters<typeof openHarness>[2] = {},
): Promise<Harness> {
  const h = await openHarness([], {}, place);
  try {
    publishAs("acme/memory", stageBlock("memory", join(h.root, "blocks")));
    const path = "./blocks/memory";
    mkdirSync(join(h.root, ".forge"), { recursive: true });
    writeFileSync(
      join(h.root, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: { memory: { source: { path } } },
      }),
    );
    const added = done(await h.call("block.add", { path }));
    const { digest } = added as { digest: string };
    const call = h.call.bind(h);
    done(await relay(call, "block.admit", { digest }));
    done(await relay(call, "config.grant", { digest, effects }));
    return h;
  } catch (error) {
    await h.close();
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
    confirmRule(): Promise<boolean>;
    remember(key: string, stamp: string): void;
    legacy(local: boolean, key: string, stamp: string): boolean;
    readonly counts: Counts;
    count(prefix: string): number;
    maxNumber(prefix: string): number;
  } {
  const rules = new Map<string, string>();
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
    confirmRule: () => Promise.resolve(true),
    remember(key, stamp) {
      rules.set(key, stamp);
    },
    legacy: (local, key, stamp) => local && rules.get(key) === stamp,
    caller: "agent",
    inProject: false,
    project: () => Promise.resolve(undefined),
    projects: () => Promise.resolve([]),
    peer: (ref: string) => Promise.resolve({ status: "not_found", ref }),
    ...levels,
    counts,
    withWriter: (body) => body(),
    withoutBusyWait: (body) => body(),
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
