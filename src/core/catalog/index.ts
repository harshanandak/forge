import { operations as catalog } from "./operations.ts";
import { operations as trust } from "../trust/operations.ts";
import { operations as state } from "../state/operations.ts";
import { Buffer } from "node:buffer";
import type { BorrowedHandle } from "../../ports/lifetime.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { inputError } from "../../contract/input-error.ts";
import { SCHEMA_BASE } from "../../contract/documents.ts";
import { bundleSchema } from "../../contract/schema-bundle.ts";
import {
  checkProvidedInterface,
  resolveComposition,
} from "../../contract/composition.ts";
import {
  type JsonSchema,
  type SchemaObject,
  type SchemaProblem,
  SchemaRegistry,
  isSchemaObject,
  schemaBudget,
} from "../../contract/schema.ts";
import {
  parseUntrustedJson,
  DEFAULT_PARSE_LIMITS,
} from "../../contract/untrusted.ts";
import {
  validateBlockManifest,
  validateConfigDocument,
  validateSemVer,
} from "../../generated/validators.ts";
import type {
  BlockManifest,
  ConfigDocument,
  ParseLimits,
} from "../../generated/types.ts";
import {
  SCHEMA_DOCUMENTS,
  INTERFACE_DOCUMENTS,
} from "../../generated/schemas.ts";
import { digest, refuse } from "../trust/index.ts";
import type { TrustStore } from "../trust/index.ts";
import { nounRefusal } from "../../contract/naming.ts";
import {
  interfaceSatisfies,
  parseInterfaceVersionRef,
  satisfiesRange,
} from "../../contract/version.ts";
import type { InterfaceDocument } from "../../generated/types.ts";

/** Root-scoped, bounded byte capture. Platform containment belongs to the adapter. */
export interface CaptureFiles {
  readonly manifestPath?: string;
  read(name: string, maxBytes: number): Uint8Array;
}

export interface FileCapturePort {
  open(
    root: string,
    shipped?: boolean,
    shownAs?: string,
  ): BorrowedHandle<CaptureFiles>;
}

export interface CaptureLimits {
  readonly maxBytes: number;
  readonly parse: ParseLimits;
}

export const DEFAULT_CAPTURE_LIMITS: CaptureLimits = {
  maxBytes: 4_194_304,
  parse: DEFAULT_PARSE_LIMITS,
};

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** A captured filename is a path, whereas a schema $ref may contain a fragment. */
function capturedUri(path: string, base: string): string {
  return new URL(path.split("/").map(encodeURIComponent).join("/"), base).href;
}

/** Captured immutable text, never paths that are loaded later. */
export class CapturedBlock {
  readonly manifest: BlockManifest;
  readonly digest: string;
  /**
   * Read from the installed package's own blocks. Installing the package is the trust step, so
   * these bytes need no admission or grants. Set only by the embedding from where it read the
   * bytes; nothing in config or the manifest can set it.
   */
  readonly shipped: boolean;
  readonly packageVersion: string | undefined;
  readonly #files: ReadonlyMap<string, string>;
  readonly #registry: SchemaRegistry;
  readonly #base: string;
  readonly #parseLimits: ParseLimits | undefined;

  constructor(
    files: ReadonlyMap<string, string>,
    manifest: BlockManifest,
    byteDigest?: string,
    shipped = false,
    buildChecked = false,
    parseLimits: ParseLimits = DEFAULT_PARSE_LIMITS,
    packageVersion?: string,
  ) {
    this.packageVersion = packageVersion;
    this.manifest = freeze(structuredClone(manifest));
    this.shipped = shipped;
    this.#files = new Map(files);
    this.#parseLimits = buildChecked ? undefined : parseLimits;
    this.digest =
      byteDigest ??
      digest(
        JSON.stringify(
          [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        ),
      );
    this.#base = "https://captured.invalid/";
    if (buildChecked) {
      this.#registry = this.#buildCheckedRegistry();
      Object.freeze(this);
      return;
    }
    const schemaPaths = new Set(
      Object.values(manifest.operations).flatMap((op) => [op.input, op.output]),
    );
    if (manifest.configSchema !== undefined)
      schemaPaths.add(manifest.configSchema);
    if (manifest.distribution?.state !== undefined)
      schemaPaths.add(manifest.distribution.state.schema);
    for (const stream of Object.values(manifest.distribution?.streams ?? {}))
      schemaPaths.add(stream.schema);
    const documents = new Map<
      string,
      import("../../contract/schema.ts").SchemaObject
    >();
    const pathsByUri = new Map(
      [...files.keys()].map((name) => [capturedUri(name, this.#base), name]),
    );
    const spend = schemaBudget();
    const pending = new Set(
      [...files.keys()].filter(
        (name) => schemaPaths.has(name) || name.endsWith(".schema.json"),
      ),
    );
    const register = (name: string): void => {
      const uri = capturedUri(name, this.#base);
      if (documents.has(uri)) return;
      const { schema, document } = this.#schemaDocument(name, uri);
      documents.set(uri, document);
      const visit = (node: unknown, level: number): void => {
        spend(level);
        if (!isSchemaObject(node)) return;
        const descend = (child: unknown) => visit(child, level + 1);
        if (typeof node.$ref === "string") {
          const target = new URL(node.$ref, uri);
          target.hash = "";
          const dependency = pathsByUri.get(target.href);
          if (dependency !== undefined) pending.add(dependency);
        }
        for (const key of ["properties", "$defs"]) {
          const children = node[key];
          if (isSchemaObject(children))
            Object.values(children).forEach(descend);
        }
        for (const key of ["allOf", "anyOf", "oneOf"]) {
          const children = node[key];
          if (Array.isArray(children)) children.forEach(descend);
        }
        for (const key of [
          "items",
          "additionalProperties",
          "propertyNames",
          "not",
          "if",
          "then",
          "else",
        ])
          if (node[key] !== undefined) descend(node[key]);
      };
      visit(schema, 0);
    };
    for (const name of pending) register(name);
    this.#registry = new SchemaRegistry(
      [...SCHEMA_DOCUMENTS, ...documents.values()],
      this.#base,
    );
    for (const op of Object.values(manifest.operations)) {
      this.#registry.validator(capturedUri(op.input, this.#base));
      this.#registry.validator(capturedUri(op.output, this.#base));
    }
    Object.freeze(this);
  }

  #schemaDocument(
    name: string,
    uri: string,
  ): { readonly schema: JsonSchema; readonly document: SchemaObject } {
    let schema: unknown;
    if (this.#parseLimits === undefined) {
      schema = JSON.parse(this.text(name));
    } else {
      const parsed = parseUntrustedJson(this.text(name), this.#parseLimits);
      if (!parsed.ok) refuse(parsed.error.code, parsed.error.message);
      schema = parsed.value;
    }
    if (!isSchemaObject(schema) && typeof schema !== "boolean")
      refuse("INPUT_INVALID", "schema must be an object or boolean");
    return {
      schema,
      document: {
        ...(typeof schema === "boolean" ? { allOf: [schema] } : schema),
        $id: uri,
      },
    };
  }

  #buildCheckedRegistry(): SchemaRegistry {
    let names: ReadonlyMap<string, string> | undefined;
    return new SchemaRegistry(SCHEMA_DOCUMENTS, this.#base, (uri) => {
      names ??= new Map(
        [...this.#files.keys()].map((name) => [
          capturedUri(name, this.#base),
          name,
        ]),
      );
      const name = names.get(uri);
      return name === undefined
        ? undefined
        : this.#schemaDocument(name, uri).document;
    });
  }

  text(path: string): string {
    const text = this.#files.get(path);
    if (text === undefined) refuse("INPUT_INVALID", `uncaptured file ${path}`);
    return text;
  }

  validate(path: string, value: unknown): boolean {
    return (
      this.#registry.validate(capturedUri(path, this.#base), value).length === 0
    );
  }

  /** Problems with a value against a captured schema, with its captured `$ref`s resolved. */
  problems(
    path: string,
    value: unknown,
    detailed: boolean | "redacted" = false,
  ): SchemaProblem[] {
    return this.#registry.validate(
      capturedUri(path, this.#base),
      value,
      detailed,
    );
  }

  /**
   * The schema a captured file describes, following root and direct-property `$ref`s. A `$ref`
   * applies alongside its sibling keywords, so the result is the referenced schema composed with
   * every sibling: `properties` merge per key and `required` unions; outer keywords win otherwise.
   */
  resolvedSchema(path: string): JsonSchema | undefined {
    const properties = (
      node: Record<string, unknown>,
      uri: string,
    ): Record<string, unknown> => {
      if (!isSchemaObject(node.properties)) return node;
      return {
        ...node,
        properties: Object.fromEntries(
          Object.entries(node.properties).map(([key, value]) => [
            key,
            resolve(value as JsonSchema, uri, false),
          ]),
        ),
      };
    };
    const resolve = (
      schema: JsonSchema | undefined,
      base: string,
      directProperties: boolean,
    ): JsonSchema | undefined => {
      let uri = base;
      let node = schema;
      const outer: Record<string, unknown>[] = [];
      for (let hop = 0; hop < 8 && isSchemaObject(node); hop += 1) {
        if (typeof node.$ref !== "string") break;
        const { $ref, ...siblings } = node;
        // Resolve each side in its own document before composing sibling keywords.
        outer.push(directProperties ? properties(siblings, uri) : siblings);
        uri = this.#registry.resolve($ref, uri);
        node = this.#registry.lookup(uri);
      }
      if (node === undefined) return undefined;
      if (directProperties && isSchemaObject(node))
        node = properties(node, uri);
      if (outer.length === 0 || node === false) return node;
      return outer.reduceRight(
        composeSchema,
        node === true ? {} : (node as Record<string, unknown>),
      );
    };
    const uri = capturedUri(path, this.#base);
    return resolve(this.#registry.lookup(uri), uri, true);
  }

  schema(path: string): unknown {
    return freeze(JSON.parse(this.text(path)) as unknown);
  }

  mcpSchema(path: string): SchemaObject {
    return bundleSchema(this.#registry, capturedUri(path, this.#base));
  }
}

/** One schema with an outer schema's keywords applied over it, for reading defaults. */
function composeSchema(
  inner: Record<string, unknown>,
  outer: Record<string, unknown>,
): Record<string, unknown> {
  const composed: Record<string, unknown> = { ...inner, ...outer };
  if (isSchemaObject(inner.properties) && isSchemaObject(outer.properties)) {
    const properties: Record<string, unknown> = { ...inner.properties };
    for (const [key, schema] of Object.entries(outer.properties)) {
      const below = properties[key];
      properties[key] =
        isSchemaObject(below) && isSchemaObject(schema)
          ? { ...below, ...schema }
          : schema;
    }
    composed.properties = properties;
  }
  const below = requiredOf(inner);
  const above = requiredOf(outer);
  if (below && above) composed.required = [...new Set([...below, ...above])];
  return composed;
}

function requiredOf(
  schema: Record<string, unknown>,
): readonly unknown[] | undefined {
  return Array.isArray(schema.required)
    ? (schema.required as readonly unknown[])
    : undefined;
}

export function codeFile(manifest: BlockManifest): string {
  return manifest.external?.program ?? manifest.entry!;
}

export function externalNotice(
  { manifest }: CapturedBlock,
  format: (text: string) => string,
): string {
  if (manifest.external === undefined) return "";
  const { program, env = [] } = manifest.external;
  return ` It runs ${format(program)} as a separate program with your own user rights, not in a sandbox. Environment variables it receives: ${env.map(format).join(", ") || "none"}. On Windows it also receives SystemRoot.`;
}

function missingField({ keyword, pointer }: SchemaProblem): number {
  return Number(keyword === "required" && pointer.lastIndexOf("/") === 0);
}

export const CREDENTIAL_ENV: RegExp =
  /TOKEN|SECRET|PASSW|PASSPHRASE|CREDENTIAL|COOKIE|AUTH(?!OR(?!IZ))|PRIVATE|(?:^|_)(?:\w*KEY|PAT|PWD|DSN)(?:_|$)/i;
const HOST_ENV = /^(?:FORGE|NODE|LD|DYLD)_/i;

function externalProblems(manifest: BlockManifest): SchemaProblem[] {
  const { external } = manifest;
  if (external === undefined) return [];
  const problems: SchemaProblem[] = [];
  const add = (pointer: string, message: string) =>
    problems.push({ pointer, keyword: "external", message });
  for (const [op, { effects, retryKey }] of Object.entries(
    manifest.operations,
  )) {
    const at = `/operations/${op}`;
    if (!Object.hasOwn(external.tools, op))
      add("/external/tools", `names no tool for operation "${op}"`);
    if (!effects.includes("external:process"))
      add(
        `${at}/effects`,
        'must include "external:process": a separate program runs',
      );
    if (external.env?.length && !effects.includes("environment:read"))
      add(
        `${at}/effects`,
        'must include "environment:read": the program receives environment variables',
      );
    if (retryKey === true)
      add(`${at}/retryKey`, "is not available to an external program");
  }
  for (const op of Object.keys(external.tools))
    if (!Object.hasOwn(manifest.operations, op))
      add(`/external/tools/${op}`, "names an operation that is not declared");
  external.env?.forEach((name, index) => {
    if (HOST_ENV.test(name) || CREDENTIAL_ENV.test(name))
      add(
        `/external/env/${index}`,
        `asks for "${name}"; Forge's own, runtime and credential variables are never passed on`,
      );
  });
  return problems;
}

const NOTHING_CHECKED: ReadonlySet<string> = new Set();

/** Reads bounded regular files contained in one root; discovery executes no module. */
export function captureBlock(
  rootPath: string,
  capture: FileCapturePort,
  limits: CaptureLimits = DEFAULT_CAPTURE_LIMITS,
  shipped = false,
  buildChecked: ReadonlySet<string> = NOTHING_CHECKED,
): CapturedBlock {
  return captureDetailed(rootPath, capture, limits, shipped, buildChecked)
    .block;
}

export function captureInstalledBlock(
  rootPath: string,
  capture: FileCapturePort,
  limits?: CaptureLimits,
): CapturedBlock {
  const block = captureBlock(rootPath, capture, limits);
  requirePersonOnly(block.manifest);
  return block;
}

function requirePersonOnly(manifest: BlockManifest): void {
  const problems = Object.entries(manifest.operations).flatMap(
    ([op, { foregroundOnly, callers, retryKey }]) => {
      if (foregroundOnly !== true) return [];
      const pointer = `/operations/${op}`;
      return [
        ...(callers.some((caller) => caller !== "human")
          ? [
              {
                pointer: `${pointer}/callers`,
                keyword: "const",
                message:
                  'must be ["human"], because only a person can run a foregroundOnly operation',
              },
            ]
          : []),
        ...(retryKey === true
          ? [
              {
                pointer: `${pointer}/retryKey`,
                keyword: "const",
                message:
                  "must be left out, because a foregroundOnly operation cannot be retried",
              },
            ]
          : []),
      ];
    },
  );
  if (problems.length > 0)
    throw new ForgeFailure(
      inputError(`block manifest of ${manifest.id}`, problems),
    );
}

export interface PackedBlock {
  readonly digest: string;
  readonly files: Readonly<Record<string, string>>;
}

function installedVersion(
  source: CaptureFiles,
  limits: ParseLimits,
): string | undefined {
  try {
    const parsed = parseUntrustedJson(
      source.read("package.json", limits.maxBytes),
      limits,
    );
    if (!parsed.ok || !isSchemaObject(parsed.value)) return undefined;
    const version = validateSemVer(parsed.value.version);
    return version.ok ? version.value : undefined;
  } catch {
    return undefined;
  }
}

function captureDetailed(
  rootPath: string,
  capture: FileCapturePort,
  limits: CaptureLimits = DEFAULT_CAPTURE_LIMITS,
  shipped = false,
  buildChecked: ReadonlySet<string> = NOTHING_CHECKED,
): {
  readonly block: CapturedBlock;
  readonly files: ReadonlyMap<string, string>;
  readonly hashes: ReadonlyMap<string, string>;
} {
  const source = capture.open(rootPath, shipped).value;
  let bytes = 0;
  const files = new Map<string, string>();
  const hashes = new Map<string, string>();
  const read = (name: string): string => {
    const cached = files.get(name);
    if (cached !== undefined) return cached;
    const data = source.read(name, limits.maxBytes - bytes);
    bytes += data.byteLength;
    if (bytes > limits.maxBytes)
      refuse("LIMIT_EXCEEDED", "capture exceeds maxBytes");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    files.set(name, text);
    hashes.set(name, digest(data));
    return text;
  };
  const parsed = parseUntrustedJson(read("block.json"), limits.parse);
  if (!parsed.ok) refuse(parsed.error.code, parsed.error.message);
  const checked = buildChecked.has(hashes.get("block.json")!)
    ? { ok: true as const, value: parsed.value as BlockManifest }
    : validateBlockManifest(parsed.value);
  if (!checked.ok) {
    const problems = new SchemaRegistry(SCHEMA_DOCUMENTS, SCHEMA_BASE)
      .validate("block.json", parsed.value, true)
      .sort((a, b) => missingField(b) - missingField(a));
    const failure = inputError(
      `block manifest ${rootPath.replaceAll("\\", "/").replace(/\/$/, "")}/${source.manifestPath ?? "block.json"}`,
      problems,
      undefined,
      {},
      [],
      undefined,
      true,
    );
    const unknown = problems.find(
      ({ keyword, pointer }) =>
        keyword === "additionalProperties" &&
        pointer.startsWith("/distribution/streams/"),
    );
    if (unknown?.expected)
      throw new ForgeFailure({
        ...failure,
        message: failure.message + ". Allowed fields: " + unknown.expected,
      });
    throw new ForgeFailure(failure);
  }
  const manifest = checked.value;
  if (
    manifest.requires?.some((binding) =>
      interfaceSatisfies("forge.routing-source@1.0.0", binding.interface),
    )
  )
    for (const [op, declaration] of Object.entries(manifest.operations))
      if (!declaration.effects.includes("files:read"))
        refuse("INPUT_INVALID", `${op} must declare files:read for routing.`);
  const duplicate = (manifest.requires ?? []).findIndex(
    ({ slot }, index, slots) => slots.findIndex((s) => s.slot === slot) < index,
  );
  if (duplicate >= 0)
    throw new ForgeFailure(
      inputError(
        `block manifest ${rootPath.replaceAll("\\", "/").replace(/\/$/, "")}/${source.manifestPath ?? "block.json"}`,
        [
          {
            pointer: `/requires/${duplicate}/slot`,
            keyword: "unique",
            message: `duplicates slot "${manifest.requires![duplicate]!.slot}"`,
          },
        ],
      ),
    );
  const external = externalProblems(manifest);
  if (external.length > 0)
    throw new ForgeFailure(
      inputError(
        `block manifest ${rootPath.replaceAll("\\", "/").replace(/\/$/, "")}/${source.manifestPath ?? "block.json"}`,
        external,
      ),
    );
  const code = codeFile(manifest);
  const paths = new Set([
    code,
    manifest.docs,
    ...(manifest.files ?? []),
    ...Object.values(manifest.operations).flatMap((op) => [
      op.input,
      op.output,
    ]),
  ]);
  if (manifest.configSchema !== undefined) paths.add(manifest.configSchema);
  if (manifest.distribution?.state !== undefined)
    paths.add(manifest.distribution.state.schema);
  for (const stream of Object.values(manifest.distribution?.streams ?? {}))
    paths.add(stream.schema);
  for (const path of paths) read(path);
  const blockDigest = digest(
    JSON.stringify(
      [...hashes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  );
  const unchanged = buildChecked.has(blockDigest);
  if (!unchanged)
    for (const path of paths)
      if (path !== code && path.endsWith(".json")) {
        const result = parseUntrustedJson(read(path), limits.parse);
        if (!result.ok) refuse(result.error.code, result.error.message);
      }
  return {
    block: new CapturedBlock(
      files,
      manifest,
      blockDigest,
      shipped,
      unchanged,
      limits.parse,
      shipped ? undefined : installedVersion(source, limits.parse),
    ),
    files,
    hashes,
  };
}

export function packBlock(
  rootPath: string,
  capture: FileCapturePort,
  limits: CaptureLimits = DEFAULT_CAPTURE_LIMITS,
): { readonly packed: PackedBlock; readonly manifestDigest: string } {
  const { block, files, hashes } = captureDetailed(
    rootPath,
    capture,
    limits,
    false,
    NOTHING_CHECKED,
  );
  const entry = codeFile(block.manifest);
  const packedFiles: Record<string, string> = {};
  for (const name of [...files.keys()].sort())
    if (name !== "block.json" && name !== entry)
      packedFiles[name] = files.get(name)!;
  return {
    manifestDigest: hashes.get("block.json")!,
    packed: {
      digest: block.digest,
      files: packedFiles,
    },
  };
}

function requiredPackedPaths(
  manifest: Record<string, unknown>,
): { readonly entry: string; readonly paths: readonly string[] } | undefined {
  if (
    typeof manifest.entry !== "string" ||
    manifest.entry.length === 0 ||
    typeof manifest.docs !== "string" ||
    typeof manifest.operations !== "object" ||
    manifest.operations === null ||
    Array.isArray(manifest.operations)
  )
    return undefined;
  const paths: string[] = [manifest.docs];
  if (manifest.files !== undefined) {
    if (!Array.isArray(manifest.files)) return undefined;
    for (const path of manifest.files) {
      if (typeof path !== "string") return undefined;
      paths.push(path);
    }
  }
  if (manifest.configSchema !== undefined) {
    if (typeof manifest.configSchema !== "string") return undefined;
    paths.push(manifest.configSchema);
  }
  if (manifest.distribution !== undefined) {
    const { distribution } = manifest;
    if (
      typeof distribution !== "object" ||
      distribution === null ||
      Array.isArray(distribution)
    )
      return undefined;
    const { state, streams } = distribution as Record<string, unknown>;
    if (streams !== undefined) {
      if (!isSchemaObject(streams)) return undefined;
      for (const stream of Object.values(streams)) {
        if (!isSchemaObject(stream) || typeof stream.schema !== "string")
          return undefined;
        paths.push(stream.schema);
      }
    }
    if (state !== undefined) {
      if (typeof state !== "object" || state === null || Array.isArray(state))
        return undefined;
      const schema = (state as Record<string, unknown>).schema;
      if (typeof schema !== "string") return undefined;
      paths.push(schema);
    }
  }
  for (const op of Object.values(
    manifest.operations as Record<string, unknown>,
  )) {
    if (typeof op !== "object" || op === null || Array.isArray(op))
      return undefined;
    const { input, output } = op as Record<string, unknown>;
    if (typeof input !== "string" || typeof output !== "string")
      return undefined;
    paths.push(input, output);
  }
  return { entry: manifest.entry, paths };
}

export function capturePackedBlock(
  rootPath: string,
  packed: PackedBlock,
  capture: FileCapturePort,
  limits: CaptureLimits = DEFAULT_CAPTURE_LIMITS,
  buildChecked: ReadonlySet<string> = NOTHING_CHECKED,
): CapturedBlock | undefined {
  if (!buildChecked.has(packed.digest)) return undefined;
  const source = capture.open(rootPath, true).value;
  let manifestData: Uint8Array;
  try {
    manifestData = source.read("block.json", limits.maxBytes);
  } catch {
    return undefined;
  }
  let bytes = manifestData.byteLength;
  if (bytes > limits.maxBytes) return undefined;
  const manifestDigest = digest(manifestData);
  if (!buildChecked.has(manifestDigest)) return undefined;
  let manifestText: string;
  let parsed: unknown;
  try {
    manifestText = new TextDecoder("utf-8", { fatal: true }).decode(
      manifestData,
    );
    parsed = JSON.parse(manifestText);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return undefined;
  const required = requiredPackedPaths(parsed as Record<string, unknown>);
  if (required === undefined) return undefined;
  let entryData: Uint8Array;
  try {
    entryData = source.read(required.entry, limits.maxBytes - bytes);
  } catch {
    return undefined;
  }
  bytes += entryData.byteLength;
  if (bytes > limits.maxBytes) return undefined;
  let entryText: string;
  try {
    entryText = new TextDecoder("utf-8", { fatal: true }).decode(entryData);
  } catch {
    return undefined;
  }
  const files = new Map<string, string>([
    ["block.json", manifestText],
    [required.entry, entryText],
  ]);
  const hashes = new Map<string, string>([
    ["block.json", manifestDigest],
    [required.entry, digest(entryData)],
  ]);
  for (const [name, text] of Object.entries(packed.files)) {
    if (name === "block.json" || name === required.entry) return undefined;
    bytes += Buffer.byteLength(text);
    if (bytes > limits.maxBytes) return undefined;
    files.set(name, text);
    hashes.set(name, digest(text));
  }
  for (const path of required.paths) if (!files.has(path)) return undefined;
  const blockDigest = digest(
    JSON.stringify(
      [...hashes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  );
  if (blockDigest !== packed.digest || !buildChecked.has(blockDigest))
    return undefined;
  return new CapturedBlock(
    files,
    parsed as BlockManifest,
    blockDigest,
    true,
    true,
  );
}

type HostInterfaces = readonly string[];

export class Catalog {
  readonly #blocks: ReadonlyMap<string, CapturedBlock>;
  readonly config: ConfigDocument;
  readonly #composition: ReturnType<typeof resolveComposition>;

  constructor(
    config: ConfigDocument,
    blocks: ReadonlyMap<string, CapturedBlock>,
    /** Supplied by the host; version-constrained blocks fail closed without it. */
    forgeVersion?: string,
    /** The embedding supplies capabilities; configuration cannot invent them. */
    coreProvides?: HostInterfaces,
  ) {
    if (!validateConfigDocument(config).ok)
      refuse("INPUT_INVALID", "invalid composition config");
    this.config = freeze(structuredClone(config));
    this.#blocks = new Map(blocks);
    for (const [name, instance] of Object.entries(this.config.blocks)) {
      if (instance.enabled === false) continue;
      const manifest = this.#blocks.get(name)?.manifest;
      if (manifest === undefined) continue;
      if (
        manifest.forgeVersion !== undefined &&
        (forgeVersion === undefined ||
          !satisfiesRange(forgeVersion, manifest.forgeVersion))
      )
        refuse(
          "INPUT_INVALID",
          `block ${manifest.id} requires Forge ${manifest.forgeVersion}; current version ${forgeVersion ?? "was not supplied"}`,
        );
      const { source } = instance;
      const { digest: captured, packageVersion } = this.#blocks.get(name)!;
      if (
        "package" in source &&
        source.version !== undefined &&
        source.version !== packageVersion
      )
        refuse(
          "INPUT_CONFLICT",
          `blocks.${name}.source.version pins ${source.version}, but package ${source.package} ${packageVersion === undefined ? "has no readable version in package.json" : "is now " + packageVersion}`,
          {
            repair: `Reinstall ${source.package}@${source.version}, or review the installed package and update blocks.${name}.source.version.`,
          },
        );
      if (
        "package" in source &&
        source.digest !== undefined &&
        source.digest !== captured
      )
        refuse(
          "INPUT_CONFLICT",
          `blocks.${name}.source.digest pins ${source.digest}, but package ${source.package} is now ${captured}`,
          {
            repair: `Review the installed package, then set blocks.${name}.source.digest to ${captured}, or install the pinned version.`,
          },
        );
      const publisher = manifest.id.split("/")[0] ?? "";
      for (const op of Object.keys(manifest.operations)) {
        const declared = op.split(".")[0] ?? "";
        const error = nounRefusal(
          instance.rename?.[declared] ?? declared,
          publisher,
          { firstPartyNouns: [] },
        );
        if (error !== undefined) refuse(error.code, error.message);
      }
      for (const provided of manifest.provides ?? []) {
        const provision = parseInterfaceVersionRef(provided.interface);
        const supported = INTERFACE_DOCUMENTS.filter(
          (doc) => doc.id === provision?.id,
        );
        if (!supported.length)
          refuse(
            "INTERFACE_INCOMPATIBLE",
            `block ${manifest.id} provides ${provided.interface}, an interface this Forge does not know. Known interfaces: ${INTERFACE_DOCUMENTS.map((doc) => `${String(doc.id)}@${String(doc.version)}`).join(", ")}`,
          );
        const document = supported.find(
          (doc) => doc.version === provided.interface.split("@")[1],
        );
        if (!document)
          refuse(
            "INTERFACE_INCOMPATIBLE",
            `Unsupported ${provided.interface}. Supported versions: ${supported.map((doc) => doc.version).join(", ")}`,
          );
        const nouns =
          provided.noun === undefined
            ? [
                ...new Set(
                  Object.keys(manifest.operations).map(
                    (op) => op.split(".")[0]!,
                  ),
                ),
              ]
            : [provided.noun];
        if (nouns.length !== 1)
          refuse(
            "INTERFACE_INCOMPATIBLE",
            `${provided.interface} must identify its provider noun`,
          );
        const problems = checkProvidedInterface(
          manifest,
          provided.interface,
          nouns[0]!,
          document as unknown as InterfaceDocument,
        );
        if (problems.length > 0)
          refuse("INTERFACE_INCOMPATIBLE", problems.join("; "));
      }
    }
    this.#composition = resolveComposition(
      this.config,
      new Map([...blocks].map(([name, block]) => [name, block.manifest])),
      coreProvides,
      coreOperationGroups.flatMap((group) => Object.keys(group)),
    );
    if (!this.#composition.ok) {
      const { errors } = this.#composition;
      if (errors.length === 1) {
        const only = errors[0]!;
        refuse(
          only.code,
          only.message,
          only.repair === undefined ? undefined : { repair: only.repair },
        );
      }
      const repairs = [
        ...new Set(
          errors.flatMap((e) => (e.repair === undefined ? [] : [e.repair])),
        ),
      ];
      refuse(
        "INPUT_INVALID",
        errors.map((e) => e.message).join("; "),
        repairs.length === 0 ? undefined : { repair: repairs.join("; ") },
      );
    }
  }

  list(): readonly string[] {
    return this.#composition.ok
      ? [...this.#composition.composition.operations.keys()].sort()
      : [];
  }

  describe(op: string): {
    readonly op: string;
    readonly blockId: string;
    readonly digest: string;
    readonly declaration: import("../../generated/types.ts").OperationDeclaration;
    readonly inputSchema: unknown;
    readonly outputSchema: unknown;
  } {
    const { block, operation } = this.resolve(op);
    return freeze({
      op,
      blockId: block.manifest.id,
      digest: block.digest,
      declaration: operation.declaration,
      inputSchema: block.schema(operation.declaration.input),
      outputSchema: block.schema(operation.declaration.output),
    });
  }

  resolve(op: string): {
    readonly block: CapturedBlock;
    readonly operation: import("../../contract/composition.ts").ResolvedOperation;
  } {
    const operation = this.#composition.ok
      ? this.#composition.composition.operations.get(op)
      : undefined;
    if (operation === undefined)
      refuse("UNKNOWN_COMMAND", `unknown operation ${op}`);
    const block = this.#blocks.get(operation.instance);
    if (block === undefined)
      refuse("PROVIDER_MISSING", "missing captured block");
    return { block, operation };
  }

  bindings(
    instance: string,
  ): readonly import("../../contract/composition.ts").SlotBinding[] {
    return this.#composition.ok
      ? this.#composition.composition.bindings.filter(
          (binding) => binding.instance === instance,
        )
      : [];
  }
}

/** Convenience path: check and capture once, then reuse a matching human admission. */
export function addBlock(
  root: string,
  trust: TrustStore,
  capture: FileCapturePort,
  limits: CaptureLimits = DEFAULT_CAPTURE_LIMITS,
): { readonly block: CapturedBlock; readonly admitted: boolean } {
  const block = captureInstalledBlock(root, capture, limits);
  try {
    trust.check(block.digest, []);
    return { block, admitted: true };
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !error.message.startsWith("ADMISSION_REQUIRED:")
    )
      throw error;
    return { block, admitted: false };
  }
}

export const coreOperationGroups: readonly BlockManifest["operations"][] = [
  catalog,
  trust,
  state,
];

/** Assemble area-owned fragments; duplicate declarations are refused. No module activation. */
export function assembleCoreManifest(
  base: Omit<BlockManifest, "operations">,
  fragments: readonly BlockManifest["operations"][],
): BlockManifest {
  const operations: BlockManifest["operations"] = {};
  for (const fragment of fragments)
    for (const [name, declaration] of Object.entries(fragment)) {
      if (Object.hasOwn(operations, name))
        refuse("NOUN_COLLISION", `duplicate core operation ${name}`);
      Object.defineProperty(operations, name, {
        value: declaration,
        enumerable: true,
      });
    }
  const manifest = { ...base, operations };
  if (!validateBlockManifest(manifest).ok)
    refuse("INPUT_INVALID", "invalid assembled core manifest");
  return freeze(manifest);
}
