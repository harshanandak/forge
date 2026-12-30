// config.* operations: the three ways in. Do nothing and the derived layer mirrors the project;
// change one thing at a time with compare-and-set edits; or import a template (templates.ts).
// Reads never write: show, explain and detect only read files.
import { ForgeFailure } from "../../contract/failure.ts";
import { compatibleConfig } from "./compatible.ts";
import { operationTimeoutProblems } from "../../contract/operation-timeouts.ts";
import {
  bindingProblems,
  resolveBindings,
} from "../../contract/composition.ts";
import { formatProblem as schemaDiagnostic } from "../../contract/input-error.ts";
import type {
  BlockManifest,
  BlockSource,
  ConfigDocument,
  ParseLimits,
  TemplateProvenance,
} from "../../generated/types.ts";
import type { ClockPort } from "../../ports/clock.ts";
import type { ConfigCodecPort } from "../../ports/config-codec.ts";
import {
  type BlockConfigSchema,
  type BlockLookup,
  type Change,
  checkDocument,
  checkInstanceConfig,
  diff,
  emptyDocument,
  encodeDocument,
  fillSources,
} from "./document.ts";
import { validateConfigDocument } from "../../generated/validators.ts";
import type { ConfigFiles } from "./files.ts";
import {
  type DerivedLayer,
  deriveLayer,
  entriesAt,
  type Ignored,
  type InvocationValue,
  type LayerEntry,
  type Layers,
  METADATA_KEYS,
  resolveLayers,
} from "./layers.ts";
import { takeOutBlock, type TakenBlock } from "./remove-block.ts";
import { absoluteUses, schemaDefaults, schemaMaps } from "./short.ts";
import {
  clone,
  digestBytes,
  formatPointer,
  getIn,
  hasIn,
  isObject,
  isPrefix,
  leaves,
  type JsonObject,
  parsePointer,
  removeIn,
  setIn,
  toPointer,
} from "./pointer.ts";
import {
  CONFIG_FILE,
  type Committed,
  commit,
  revisionConflict,
  type ProjectConfig,
  readProject,
  type StoreDeps,
} from "./store.ts";

export interface ConfigEnvironment extends StoreDeps, BlockLookup {
  readonly warn?: (message: string) => void;
  readonly warnUnknownConfig?: (name: string, paths: readonly string[]) => void;
  readonly files: ConfigFiles;
  readonly codec: ConfigCodecPort;
  readonly clock: ClockPort;
  /** Observations from the installed detector operations, read afresh on every call. */
  readonly detect: (attached?: readonly string[]) => readonly unknown[];
  readonly limits?: ParseLimits;
}

export interface Instance {
  readonly name: string;
  readonly source: BlockSource;
  readonly enabled: boolean;
}

export interface ShowResult {
  readonly valid: boolean;
  readonly file: string;
  readonly revision: string;
  /** False when the project has no config file (or an empty one): everything comes from detection. */
  readonly configured: boolean;
  /** Block instances the project config switches on. Detection alone never adds one. */
  readonly instances: readonly Instance[];
  readonly templates: readonly TemplateProvenance[];
  readonly values: readonly LayerEntry[];
  readonly ignored: readonly Ignored[];
  /** Why the config file cannot be used as it is, if it cannot. */
  readonly problems: readonly string[];
  /** Parts of the file left out of every other field because they are not valid, with where they are. */
  readonly excluded: readonly Excluded[];
  readonly effective: JsonObject;
}

export interface Excluded {
  readonly pointer: string;
  readonly problems: readonly string[];
}

/**
 * The part of a decoded document a schema problem makes unusable: a whole block instance, template
 * record or owner record, else the top-level key. Show leaves these out and reports them instead.
 */
function excludedAt(pointer: string): string[] {
  const segments = parsePointer(pointer) ?? [];
  const [top] = segments;
  if (top === undefined) return [];
  if (
    (top === "blocks" || top === "templates" || top === "owners") &&
    segments.length >= 2
  )
    return segments.slice(0, 2);
  return [top];
}

/**
 * The document with every invalid part removed, and what was removed. `implied` lists the sources
 * filled in from a built-in's short name; they are not in the file, so they resolve as defaults.
 */
function usable(
  document: JsonObject | undefined,
  lookup: ConfigEnvironment,
  format?: ProjectConfig["format"],
): {
  document: JsonObject | undefined;
  excluded: Excluded[];
  implied: string[];
} {
  if (document === undefined) return { document, excluded: [], implied: [] };
  const filled = clone(document);
  const implied = fillSources(filled, lookup);
  const checked = validateConfigDocument(filled);
  const uses = absoluteUses(filled);
  if (checked.ok && uses.length === 0)
    return { document: filled, excluded: [], implied };
  // an absolute `use` is its instance's whole problem; the schema's echoes of it add nothing
  const flagged = uses.map((u) => u.pointer.replace(/\/use$/, ""));
  const problems = [
    ...uses,
    ...(checked.ok ? [] : checked.problems).filter(
      (p) =>
        !flagged.some((f) => p.pointer === f || p.pointer.startsWith(`${f}/`)),
    ),
  ];
  const file = CONFIG_FILE;
  const shape =
    'schemaVersion: forge.config/1; blocks: {name: {source: {builtin: "publisher/name"} or {path: "./block"} or {package: "name"}, enabled: boolean, config: {}}}; templates: [{template: "publisher/name@1.0.0", digest: "sha256:<64 lowercase hex>"}]; values: {}';
  const byUnit = new Map<string, string[]>();
  let showShape = false;
  for (const problem of problems) {
    const unit = formatPointer(excludedAt(problem.pointer));
    const found = byUnit.get(unit) ?? [];
    const segments = parsePointer(problem.pointer) ?? [];
    const field = segments[0] ?? "";
    const detailed =
      "keyword" in problem &&
      (problem.keyword === "additionalProperties" ||
        problem.keyword === "required") &&
      segments.length === 1;
    showShape ||= detailed;
    found.push(
      detailed
        ? `${file}: ${field}: ${problem.keyword === "required" ? "missing required field; define blocks with selected sources" : (format?.fields[field] ?? "unknown field; no current equivalent is declared")}. Expected current shape: see schemaVersion, blocks/source, templates/digest and values below. Fix: preserve settings in a backup and translate explicitly; no automatic mapping.`
        : schemaDiagnostic(
            { keyword: "path", ...problem },
            filled,
            undefined,
            file,
          ),
    );
    byUnit.set(unit, found);
  }
  const excluded = [...byUnit.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pointer, problems]) => ({ pointer, problems }));
  if (format !== undefined)
    excluded[0]?.problems.unshift(`${file}: old ${format.name} format`);
  if (showShape)
    excluded
      .at(-1)
      ?.problems.push(
        `Expected current shape: ${shape}. Then run config show.`,
      );
  if (byUnit.has("")) return { document: undefined, excluded, implied: [] };
  const dropped = new Set<number>();
  for (const { pointer } of excluded) {
    const segments = parsePointer(pointer) ?? [];
    // template records are array items: drop them together so the indices stay right
    if (segments[0] === "templates" && segments.length === 2)
      dropped.add(Number(segments[1]));
    else removeIn(filled, segments);
  }
  if (Array.isArray(filled.templates) && dropped.size > 0)
    filled.templates = filled.templates.filter((_, i) => !dropped.has(i));
  return {
    document: filled,
    excluded,
    implied: implied.filter((p) => hasIn(filled, parsePointer(p) ?? [])),
  };
}

/** Each configured instance's block config schema, if its block supplies one. */
function blockSchemas(
  document: JsonObject | undefined,
  lookup: BlockLookup,
): Array<[string, BlockConfigSchema]> {
  const blocks = isObject(document?.blocks) ? document.blocks : {};
  return Object.entries(blocks).flatMap(([name, instance]) => {
    if (!isObject(instance) || !isObject(instance.source)) return [];
    const schema = lookup.blockConfig?.(
      name,
      instance.source as unknown as BlockSource,
    );
    return schema === undefined ? [] : [[name, schema] as const];
  });
}

/**
 * The one effective-config resolver: default < derived < project file < invocation. The default
 * layer is each instance's configSchema defaults plus the sources `implied` by short names.
 */
function resolve(
  lookup: BlockLookup,
  document: JsonObject | undefined,
  implied: readonly string[],
  derived: DerivedLayer,
  invocation: readonly InvocationValue[] = [],
): Layers {
  const project = document === undefined ? undefined : clone(document);
  const defaults: InvocationValue[] = [];
  for (const pointer of implied) {
    const segments = parsePointer(pointer) ?? [];
    defaults.push({ segments, value: getIn(document ?? {}, segments) });
    if (project !== undefined) removeIn(project, segments);
  }
  for (const { segments } of invocation)
    if (project !== undefined) removeIn(project, segments);
  for (const [name, { schema }] of blockSchemas(document, lookup))
    for (const { key, value } of schemaDefaults(schema))
      defaults.push({ segments: ["blocks", name, "config", key], value });
  return resolveLayers(
    derived,
    project,
    invocation,
    defaults,
    mapKeys(document, lookup),
  );
}

/** The config keys each instance's schema declares as maps, which the project declares whole. */
function mapKeys(
  document: JsonObject | undefined,
  lookup: BlockLookup,
): string[][] {
  return blockSchemas(document, lookup).flatMap(([name, { schema }]) =>
    schemaMaps(schema).map((key) => ["blocks", name, "config", key]),
  );
}

/** Where a value came from: a block's schema default, detection, the file, a template, or the call. */
export type ValueSource =
  "default" | "derived" | "project" | "template" | "invocation";

function sourceOf(entry: LayerEntry): ValueSource {
  if (entry.layer !== "project") return entry.layer;
  return entry.owner !== undefined && !entry.owner.edited
    ? "template"
    : "project";
}

function ownerOf(
  entries: readonly LayerEntry[],
  segments: readonly string[],
  set: boolean,
): LayerEntry | undefined {
  const pointer = formatPointer(segments);
  const exact = entries.find((e) => e.active && e.pointer === pointer);
  if (exact !== undefined) return exact;
  if (!set) return undefined;
  let covering: LayerEntry | undefined;
  let coveringDepth = -1;
  for (const entry of entries) {
    if (!entry.active) continue;
    const at = parsePointer(entry.pointer) ?? [];
    if (
      at.length < segments.length &&
      at.length > coveringDepth &&
      isPrefix(at, segments)
    ) {
      covering = entry;
      coveringDepth = at.length;
    }
  }
  if (covering === undefined) return undefined;
  const coveringSource = sourceOf(covering);
  const mixed = entries.some((entry) => {
    if (!entry.active) return false;
    const at = parsePointer(entry.pointer) ?? [];
    return (
      at.length > segments.length &&
      isPrefix(segments, at) &&
      sourceOf(entry) !== coveringSource
    );
  });
  return mixed ? undefined : covering;
}

export interface ExplainResult {
  readonly pointer: string;
  readonly set: boolean;
  readonly value: unknown;
  readonly layer: LayerEntry["layer"] | null;
  readonly source: ValueSource | null;
  readonly entries: readonly LayerEntry[];
}

export interface PatchStep {
  readonly op: "set" | "remove";
  readonly path: string;
  readonly value?: unknown;
}

export interface WriteResult {
  readonly file: string;
  readonly previousRevision: string;
  readonly revision: string;
  readonly changes: readonly Change[];
  /** True when the edit removed the file because nothing is configured any more. */
  readonly fileRemoved: boolean;
}

export interface PreviewResult {
  readonly file: string;
  readonly revision: string;
  readonly valid: boolean;
  readonly error?: ForgeFailure["error"];
  readonly changes: readonly Change[];
  /** The file text the edit would write; null when it would remove the file. */
  readonly text: string | null;
}

function invalidPath(path: string): ForgeFailure {
  return new ForgeFailure({
    code: "INPUT_INVALID",
    message: `"${path}" is not a config path`,
    retry: "never",
    repair:
      "use a JSON Pointer such as /blocks/<instance>/config/<key>, or <instance>.<key> for an instance's config",
  });
}

function segmentsOf(path: string): string[] {
  const segments = toPointer(path);
  if (segments === undefined) throw invalidPath(path);
  return segments;
}

/** Edits go through the config API, never into provenance records directly. */
function refuseMetadata(path: string, segments: readonly string[]): void {
  if (segments.length === 0 || METADATA_KEYS.includes(segments[0] ?? "")) {
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: `${path} is managed by Forge and cannot be edited directly`,
      retry: "never",
      repair:
        "import or remove templates with template import and template remove",
    });
  }
}

export function writable(current: ProjectConfig): JsonObject {
  if (current.unreadable !== undefined) {
    throw new ForgeFailure({
      ...current.unreadable,
      repair: `fix ${CONFIG_FILE} by hand, or restore it from version control`,
    });
  }
  return current.document === undefined
    ? emptyDocument()
    : clone(current.document);
}

export function planBytes(
  env: ConfigEnvironment,
  current: ProjectConfig,
  next: JsonObject,
  repair?: (pointer: string) => string,
  keepFile = false,
): { bytes: Uint8Array | null; changes: Change[] } {
  if (!Object.hasOwn(next, "blocks")) next.blocks = {};
  const explicit = clone(next);
  for (const pointer of fillSources(next, env)) {
    const path = parsePointer(pointer) ?? [];
    if (!hasIn(current.document, path.slice(0, 2)))
      setIn(explicit, path, getIn(next, path));
  }
  checkDocument(next, repair);
  const proposed = next as unknown as ConfigDocument;
  const manifests = new Map<string, BlockManifest>();
  const hasBindings = Object.values(proposed.blocks).some(
    (instance) => instance.enabled !== false && instance.bind !== undefined,
  );
  if (env.blockManifest !== undefined)
    for (const [name, instance] of Object.entries(proposed.blocks)) {
      if (
        instance.enabled === false ||
        !(instance.operationTimeouts || instance.rename || hasBindings)
      )
        continue;
      try {
        manifests.set(name, env.blockManifest(name, instance.source));
      } catch {
        // Unavailable sources are reported by the catalog, not timeout validation.
      }
    }
  const problems = operationTimeoutProblems(proposed, manifests);
  problems.push(...bindingProblems(proposed, manifests));
  if (hasBindings)
    problems.push(...resolveBindings(proposed, manifests).problems);
  if (problems.length > 0) {
    const first = problems[0]!;
    throw new ForgeFailure({
      ...first,
      message: problems
        .map((problem) =>
          problem.repair && !problem.message.includes(problem.repair)
            ? `${problem.message}. Fix: ${problem.repair}`
            : problem.message,
        )
        .join("\n"),
    });
  }
  // check what the block will run with, so a detected or default value counts without being saved
  const detected = deriveLayer(env.detect());
  const { effective } = resolve(env, next, [], detected);
  const nodeFact = (key: string) =>
    detected.ignored.some(
      (entry) =>
        entry.detector === "project.detect" &&
        entry.key === `/blocks/project/detected/node/${key}`,
    );
  for (const [name, schema] of blockSchemas(next, env)) {
    const config = getIn(effective, ["blocks", name, "config"]) ?? {};
    checkInstanceConfig(
      name,
      compatibleConfig(
        name,
        config,
        schema.check(config),
        env.warnUnknownConfig,
        (value) => schema.check(value),
      ).problems,
      repair,
      name === "check" &&
        nodeFact("scripts") &&
        !nodeFact("packageManager") &&
        !nodeFact("packageManagerConflict"),
    );
  }
  const bytes = encodeDocument(
    explicit,
    env.codec,
    current.bytes === undefined
      ? undefined
      : new TextDecoder("utf-8", { ignoreBOM: true }).decode(current.bytes),
    current.document ?? emptyDocument(),
    env.warn,
    env.limits,
    keepFile,
  );
  const after = bytes === null ? undefined : explicit;
  return { bytes, changes: diff(current.document, after) };
}

function written(
  committed: Committed,
  changes: readonly Change[],
): WriteResult {
  return {
    file: CONFIG_FILE,
    previousRevision: committed.from,
    revision: committed.to,
    changes: committed.changed ? changes : [],
    fileRemoved: committed.fileRemoved,
  };
}

function applySteps(
  document: JsonObject,
  steps: readonly PatchStep[],
): JsonObject {
  if (steps.length === 0) {
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: "the patch has no steps",
      retry: "never",
    });
  }
  for (const step of steps) {
    const segments = segmentsOf(step.path);
    refuseMetadata(step.path, segments);
    if (step.op === "set") {
      if (step.value === undefined) {
        throw new ForgeFailure({
          code: "INPUT_INVALID",
          message: `the set step for ${step.path} has no value`,
          retry: "never",
        });
      }
      setIn(document, segments, clone(step.value));
    } else {
      removeIn(document, segments);
    }
  }
  return document;
}

export interface ConfigApi {
  show(input?: { readonly invocation?: readonly PatchStep[] }): ShowResult;
  explain(input: { readonly path: string }): ExplainResult;
  detect(): DetectResult;
  preview(input: { readonly patch: readonly PatchStep[] }): PreviewResult;
  apply(input: {
    readonly patch: readonly PatchStep[];
    readonly expectRevision: string;
  }): WriteResult;
  removeBlock(input: {
    readonly name: string;
    readonly dryRun?: boolean;
    readonly expectRevision?: string;
  }): RemoveBlockResult;
}

export interface RemoveBlockResult extends WriteResult, TakenBlock {
  readonly block: string;
  readonly dryRun: boolean;
  readonly text?: string;
}

export interface DetectResult {
  readonly observations: readonly LayerEntry[];
  readonly ignored: readonly Ignored[];
}

export function createConfig(env: ConfigEnvironment): ConfigApi {
  const derive = (document: JsonObject | undefined): DerivedLayer =>
    deriveLayer(
      env.detect(
        Object.keys(isObject(document?.blocks) ? document.blocks : {}),
      ),
    );

  const edit = (
    op: string,
    expectRevision: string,
    change: (document: JsonObject, current: ProjectConfig) => JsonObject,
  ): WriteResult => {
    let changes: Change[] = [];
    const committed = commit(env, op, expectRevision, (current) => {
      const planned = planBytes(
        env,
        current,
        change(writable(current), current),
      );
      changes = planned.changes;
      return { bytes: planned.bytes };
    });
    return written(committed, changes);
  };

  return {
    show(input = {}) {
      const current = readProject(env);
      const invocation: InvocationValue[] = (input.invocation ?? [])
        .filter((step) => step.op === "set")
        .map((step) => {
          const segments = segmentsOf(step.path);
          refuseMetadata(step.path, segments);
          return { segments, value: step.value };
        });
      let patched = clone(current.document);
      for (const { segments, value } of invocation)
        setIn((patched ??= emptyDocument()), segments, clone(value));
      const { document, excluded, implied } = usable(
        patched,
        env,
        current.format,
      );
      const kept = invocation
        .flatMap(({ segments, value }) => leaves(value, undefined, segments))
        .filter(({ segments }) => hasIn(document, segments))
        .filter(
          ({ segments, value }) =>
            !isObject(value) || leaves(getIn(document, segments)).length === 0,
        )
        .map(({ segments, value }) => ({
          segments,
          value,
        }));
      const derived = derive(document);
      const layers = resolve(env, document, implied, derived, kept);
      const blocks = isObject(document?.blocks) ? document.blocks : {};
      const instances: Instance[] = [];
      for (const [name, instance] of Object.entries(blocks)) {
        if (!isObject(instance) || !isObject(instance.source)) continue;
        instances.push({
          name,
          source: instance.source as unknown as BlockSource,
          enabled: instance.enabled !== false,
        });
      }
      return {
        valid: current.unreadable === undefined && excluded.length === 0,
        file: CONFIG_FILE,
        revision: current.revision,
        configured:
          current.document !== undefined || current.unreadable !== undefined,
        instances,
        templates: Array.isArray(document?.templates)
          ? (document.templates as TemplateProvenance[])
          : [],
        values: layers.entries,
        ignored: derived.ignored,
        problems: [
          ...(current.unreadable === undefined
            ? []
            : [current.unreadable.message]),
          ...excluded.flatMap((e) => e.problems),
        ],
        excluded,
        effective: layers.effective,
      };
    },

    explain(input) {
      const segments = segmentsOf(input.path);
      const current = readProject(env);
      const { document, implied } = usable(
        current.document,
        env,
        current.format,
      );
      const layers = resolve(env, document, implied, derive(document));
      const entries = entriesAt(layers, segments);
      const set = hasIn(layers.effective, segments);
      const owner = ownerOf(entries, segments, set);
      return {
        pointer: formatPointer(segments),
        set,
        value: set ? (getIn(layers.effective, segments) ?? null) : null,
        layer: owner?.layer ?? null,
        source: owner === undefined ? null : sourceOf(owner),
        entries,
      };
    },

    detect() {
      const derived = deriveLayer(env.detect());
      return {
        observations: resolveLayers(derived, undefined).entries,
        ignored: derived.ignored,
      };
    },

    preview(input) {
      const current = readProject(env);
      try {
        const next = applySteps(writable(current), input.patch);
        const planned = planBytes(env, current, next);
        return {
          file: CONFIG_FILE,
          revision: current.revision,
          valid: true,
          changes: planned.changes,
          text:
            planned.bytes === null
              ? null
              : new TextDecoder().decode(planned.bytes),
        };
      } catch (error) {
        if (!(error instanceof ForgeFailure)) throw error;
        return {
          file: CONFIG_FILE,
          revision: current.revision,
          valid: false,
          error: error.error,
          changes: [],
          text: null,
        };
      }
    },

    apply(input) {
      return edit("config.apply", input.expectRevision, (document) =>
        applySteps(document, input.patch),
      );
    },

    removeBlock({ name, dryRun = false, expectRevision }) {
      const current = readProject(env);
      const { revision } = current;
      if (expectRevision !== undefined && expectRevision !== revision)
        throw revisionConflict(expectRevision, revision);
      const next = writable(current);
      const taken = takeOutBlock(next, name, revision, env);
      const { bytes, changes } = planBytes(env, current, next, undefined, true);
      if (!dryRun) commit(env, "block.remove", revision, () => ({ bytes }));
      return {
        block: name,
        ...taken,
        dryRun,
        file: CONFIG_FILE,
        previousRevision: revision,
        revision: digestBytes(bytes!),
        changes,
        fileRemoved: false,
        ...(dryRun ? { text: new TextDecoder().decode(bytes!) } : {}),
      };
    },
  };
}
