import { parseJsonWithUniqueNames } from "../../contract/json-unique-names.ts";
import {
  validateWithSchema,
  type SchemaObject,
} from "../../contract/schema.ts";
import { parseUntrustedJson } from "../../contract/untrusted.ts";
import { digestBytes, digestValue } from "../../core/config/pointer.ts";
import type { ConfigCodecPort } from "../../ports/config-codec.ts";
import {
  hygieneTargetPaths,
  patchToolList,
  readToolList,
  renderHygiene,
  type HygieneNotice,
  type HygienePatch,
} from "./hygiene.ts";
import type { CompiledSystemBundle } from "./index.ts";
import { BLOCK_END, BLOCK_START, type RenderedFile } from "./instructions.ts";
import type { RenderedServers } from "./mcp.ts";
import {
  findManagedBlock,
  formatSettingsDoc,
  parseSettingsDoc,
  readNestedKey,
  renderTomlServers,
  spliceManagedBlock,
  TOML_BLOCK_END,
  TOML_BLOCK_START,
  writeNestedKey,
} from "./settings.ts";

export const APPLIED_SCHEMA_VERSION = "forge.agent-config-applied/1";
export const JOURNAL_SCHEMA_VERSION = "forge.agent-config-journal/1";

export const CHANGE_SECTIONS = [
  "routing",
  "instructions",
  "skills",
  "mcp",
  "workflows",
  "hooks",
  "hygiene",
] as const;
export type ChangeSection = (typeof CHANGE_SECTIONS)[number];
export type WriteKind = "standalone" | "block" | "json-keys" | "yaml-keys";
export type ApplyNotice =
  | HygieneNotice
  | {
      readonly code: "MANUAL_STEP";
      readonly harness: string;
      readonly flag: "externalSkills" | "blocks";
      readonly instruction: string;
    };

export const ROUTING_POLICY_PATH = ".agent-state/forge-routing-policy.json";
export const FORMER_ROUTING_POLICY_PATH = ".agent-state/routing-policy.json";

export const REMOVABLE_STANDALONE_ROOTS = [
  ".agents/skills/",
  ".agents/hooks/",
  ".claude/skills/",
  ".t3/workflows/",
] as const;

export function isRemovableStandalonePath(path: string): boolean {
  if (path === FORMER_ROUTING_POLICY_PATH) return true;
  if (!REMOVABLE_STANDALONE_ROOTS.some((root) => path.startsWith(root)))
    return false;
  const segments = path.split("/");
  return (
    segments.length >= 3 &&
    !segments.some(
      (segment) =>
        segment === "" ||
        segment === "." ||
        segment === ".." ||
        segment.includes("\\"),
    )
  );
}

const DIGEST_RE = "^sha256:[0-9a-f]{64}$";
const PROFILE_SCHEMA = {
  type: "string",
  pattern: "^[a-z0-9][a-z0-9-]*$",
  maxLength: 64,
};
const APPLIED_STATE_SCHEMA: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: [
    "schemaVersion",
    "profile",
    "revision",
    "bundleDigest",
    "sections",
    "files",
    "updatedAt",
  ],
  properties: {
    schemaVersion: { const: APPLIED_SCHEMA_VERSION },
    profile: PROFILE_SCHEMA,
    revision: { type: "integer", minimum: 1, maximum: 1_000_000_000 },
    bundleDigest: { type: "string", pattern: DIGEST_RE },
    sections: {
      type: "object",
      additionalProperties: false,
      required: [...CHANGE_SECTIONS],
      properties: Object.fromEntries(
        CHANGE_SECTIONS.map((name) => [
          name,
          { type: "string", pattern: DIGEST_RE },
        ]),
      ),
    },
    files: {
      type: "object",
      additionalProperties: { type: "string", pattern: DIGEST_RE },
    },
    updatedAt: { type: "string", minLength: 1, maxLength: 64 },
  },
};

const JOURNAL_KEY_SCHEMA: SchemaObject = {
  type: "array",
  items: { type: "string", minLength: 1, maxLength: 128 },
  minItems: 1,
  maxItems: 8,
};
const JOURNAL_SCHEMA: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: [
    "schemaVersion",
    "status",
    "profile",
    "revision",
    "bundleDigest",
    "entries",
    "startedAt",
  ],
  properties: {
    schemaVersion: { const: JOURNAL_SCHEMA_VERSION },
    status: { enum: ["pending", "committed"] },
    profile: PROFILE_SCHEMA,
    revision: { type: "integer", minimum: 1, maximum: 1_000_000_000 },
    bundleDigest: { type: "string", pattern: DIGEST_RE },
    backupId: {
      type: "string",
      pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    },
    previousApplied: APPLIED_STATE_SCHEMA,
    entries: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "kind", "expectedAfterSha256"],
        properties: {
          path: { type: "string", minLength: 1, maxLength: 512 },
          kind: { enum: ["standalone", "block", "json-keys", "yaml-keys"] },
          action: { enum: ["write", "delete"] },
          keysPatched: {
            type: "array",
            items: JOURNAL_KEY_SCHEMA,
            minItems: 1,
            maxItems: 32,
          },
          beforeSha256: { type: "string", pattern: DIGEST_RE },
          expectedAfterSha256: { type: "string", pattern: DIGEST_RE },
          backupFile: { type: "string", pattern: "^file-[0-9]+$" },
        },
      },
    },
    startedAt: { type: "string", minLength: 1, maxLength: 64 },
  },
};

export interface AppliedStateRecord {
  readonly schemaVersion: typeof APPLIED_SCHEMA_VERSION;
  readonly profile: string;
  readonly revision: number;
  readonly bundleDigest: string;
  readonly sections: Readonly<Record<ChangeSection, string>>;
  readonly files: Readonly<Record<string, string>>;
  readonly updatedAt: string;
}

export interface JournalKeyValue {
  readonly key: readonly string[];
  readonly present: boolean;
  readonly value: unknown;
}

export interface JournalEntry {
  readonly path: string;
  readonly kind: WriteKind;
  readonly action?: "write" | "delete";
  readonly keysPatched?: readonly (readonly string[])[];
  readonly beforeSha256?: string;
  readonly expectedAfterSha256: string;
  readonly backupFile?: string;
}

export interface ApplyJournalRecord {
  readonly schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  readonly status: "pending" | "committed";
  readonly profile: string;
  readonly revision: number;
  readonly bundleDigest: string;
  readonly backupId?: string;
  readonly previousApplied?: AppliedStateRecord;
  readonly entries: readonly JournalEntry[];
  readonly startedAt: string;
}

export interface PlanRefusal {
  readonly code:
    "ENV_MISSING" | "DRIFT_LOCAL_EDIT" | "TARGET_UNREADABLE" | "FILE_INVALID";
  readonly path: string;
  readonly message: string;
}

export interface PlannedWrite {
  readonly path: string;
  readonly kind: WriteKind;
  readonly action?: "write" | "delete";
  readonly changed: boolean;
  readonly beforeSha256: string | undefined;
  readonly afterSha256: string;
  readonly ownershipDigest: string;
  readonly content: Uint8Array;
}

export type ApplyPlanResult =
  | {
      readonly ok: true;
      readonly writes: readonly PlannedWrite[];
      readonly sections: Readonly<Record<ChangeSection, string>>;
      readonly changedSections: readonly ChangeSection[];
      readonly ownership: Readonly<Record<string, string>>;
      readonly notices: readonly ApplyNotice[];
    }
  | { readonly ok: false; readonly refusals: readonly PlanRefusal[] };

export const hygieneOwnershipKey = (path: string, id: string): string =>
  `${path}#harnessHygiene/${id}`;

const encoder = new TextEncoder();
const decodeUtf8 = (bytes: Uint8Array): string | undefined => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

function parseClosedJson<T>(text: string, schema: SchemaObject): T | undefined {
  if (!parseUntrustedJson(text).ok) return undefined;
  let value: unknown;
  try {
    value = parseJsonWithUniqueNames(text);
  } catch {
    return undefined;
  }
  return validateWithSchema(schema, value, "redacted").length === 0
    ? (value as T)
    : undefined;
}

export const parseAppliedState = (
  text: string,
): AppliedStateRecord | undefined =>
  parseClosedJson<AppliedStateRecord>(text, APPLIED_STATE_SCHEMA);

export const parseApplyJournal = (
  text: string,
): ApplyJournalRecord | undefined =>
  parseClosedJson<ApplyJournalRecord>(text, JOURNAL_SCHEMA);

export function digestJournalKeys(states: readonly JournalKeyValue[]): string {
  return digestValue(
    states.map(({ key, present, value }) => ({ key, present, value })),
  );
}

export function buildApplyJournal(options: {
  readonly profile: string;
  readonly revision: number;
  readonly bundleDigest: string;
  readonly backupId: string;
  readonly backupFiles: ReadonlyMap<string, string>;
  readonly keyStates: ReadonlyMap<string, readonly JournalKeyValue[]>;
  readonly previousApplied: AppliedStateRecord | undefined;
  readonly writes: readonly PlannedWrite[];
  readonly startedAt: string;
}): ApplyJournalRecord {
  const entries = options.writes
    .filter((write) => write.changed)
    .map((write) => {
      const states = options.keyStates.get(write.path) ?? [];
      const backupFile = options.backupFiles.get(write.path);
      return {
        path: write.path,
        kind: write.kind,
        ...(write.action === "delete" ? { action: "delete" as const } : {}),
        ...(states.length > 0
          ? { keysPatched: states.map(({ key }) => key) }
          : {}),
        ...(write.beforeSha256 !== undefined
          ? { beforeSha256: write.beforeSha256 }
          : {}),
        expectedAfterSha256:
          states.length > 0 ? digestJournalKeys(states) : write.ownershipDigest,
        ...(backupFile !== undefined ? { backupFile } : {}),
      };
    });
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    status: "pending",
    profile: options.profile,
    revision: options.revision,
    bundleDigest: options.bundleDigest,
    backupId: options.backupId,
    ...(options.previousApplied !== undefined
      ? { previousApplied: options.previousApplied }
      : {}),
    entries,
    startedAt: options.startedAt,
  };
}

export function sectionDigests(
  bundle: CompiledSystemBundle,
): Record<ChangeSection, string> {
  const pair = (files: readonly { path: string; digest: string }[]) =>
    files.map(({ path, digest }) => [path, digest]);
  return {
    routing: digestValue(
      bundle.manifest.profile.routingScope
        ? {
            files: pair(bundle.routing),
            scope: bundle.manifest.profile.routingScope,
            deniedProviders: bundle.manifest.profile.deniedProviders ?? [],
          }
        : pair(bundle.routing),
    ),
    instructions: digestValue({
      harnesses: bundle.manifest.profile.harnesses,
      budgets: bundle.manifest.budgets ?? null,
      files: pair(bundle.instructions),
    }),
    skills: digestValue([
      ...bundle.skills.map(({ name, files }) => [name, pair(files)]),
      ...pair(bundle.externalSkills),
    ]),
    mcp: digestValue({
      harnesses: bundle.manifest.profile.harnesses,
      mcp: pair(bundle.mcp),
      secrets: pair(bundle.secrets),
      secretBlock: bundle.manifest.profile.secretBlock ?? null,
    }),
    workflows: digestValue(pair(bundle.workflows)),
    hooks: digestValue(pair(bundle.hooks)),
    hygiene: digestValue(bundle.manifest.harnessHygiene ?? null),
  };
}

export function computeChangedSections(
  bundle: CompiledSystemBundle,
  previous: Readonly<Record<string, string>> | undefined,
  current: Readonly<Record<ChangeSection, string>>,
): ChangeSection[] {
  if (previous !== undefined)
    return CHANGE_SECTIONS.filter((name) => previous[name] !== current[name]);
  const populated: Record<ChangeSection, boolean> = {
    routing: bundle.routing.length > 0,
    instructions: bundle.instructions.length > 0,
    skills: bundle.skills.length > 0 || bundle.externalSkills.length > 0,
    mcp: bundle.mcp.length > 0 || bundle.secrets.length > 0,
    workflows: bundle.workflows.length > 0,
    hooks: bundle.hooks.length > 0,
    hygiene: bundle.manifest.harnessHygiene !== undefined,
  };
  return CHANGE_SECTIONS.filter((name) => populated[name]);
}

export interface LinkedClaudeSkills {
  readonly allLinked: boolean;
  readonly names: ReadonlySet<string>;
}

export function isLinkedClaudeSkillPath(
  path: string,
  linked: LinkedClaudeSkills | undefined,
): boolean {
  if (!linked || !path.startsWith(".claude/skills/")) return false;
  if (linked.allLinked) return true;
  const name = path.slice(".claude/skills/".length).split("/", 1)[0];
  return name !== undefined && linked.names.has(name);
}

function bundleStandaloneTargets(
  bundle: CompiledSystemBundle,
  linkedClaudeSkills?: LinkedClaudeSkills,
): readonly { readonly path: string; readonly content: Uint8Array }[] {
  const targets: { path: string; content: Uint8Array }[] = [];
  const hasClaude = bundle.manifest.profile.harnesses.includes("claude");
  for (const skill of bundle.skills)
    for (const file of skill.files) {
      targets.push({ path: `.agents/${file.path}`, content: file.content });
      const claudePath = `.claude/${file.path}`;
      if (hasClaude && !isLinkedClaudeSkillPath(claudePath, linkedClaudeSkills))
        targets.push({ path: claudePath, content: file.content });
    }
  const routingFile = bundle.routing.find(
    ({ path }) => path === bundle.manifest.profile.routing,
  );
  if (routingFile)
    targets.push({
      path: ROUTING_POLICY_PATH,
      content: routingFile.content,
    });
  for (const file of bundle.workflows)
    targets.push({ path: `.t3/${file.path}`, content: file.content });
  for (const file of bundle.hooks)
    targets.push({ path: `.agents/${file.path}`, content: file.content });
  return targets;
}

function externalSkillNotices(bundle: CompiledSystemBundle): ApplyNotice[] {
  const notices: ApplyNotice[] = [];
  for (const file of bundle.externalSkills) {
    const text = decodeUtf8(file.content);
    let names: string[] | undefined;
    if (text !== undefined) {
      try {
        const parsed: unknown = parseJsonWithUniqueNames(text);
        const list = Array.isArray(parsed)
          ? parsed
          : parsed !== null &&
              typeof parsed === "object" &&
              Array.isArray((parsed as { skills?: unknown }).skills)
            ? (parsed as { skills: unknown[] }).skills
            : undefined;
        if (list !== undefined) {
          if (list.length === 0) continue;
          names = [
            ...new Set(
              list.flatMap((entry) => {
                if (typeof entry === "string" && entry.trim() !== "")
                  return [entry.trim()];
                if (entry !== null && typeof entry === "object") {
                  const record = entry as { name?: unknown; id?: unknown };
                  if (typeof record.name === "string" && record.name.trim())
                    return [record.name.trim()];
                  if (typeof record.id === "string" && record.id.trim())
                    return [record.id.trim()];
                }
                return [];
              }),
            ),
          ];
        }
      } catch {
        names = undefined;
      }
    }
    const label =
      names !== undefined && names.length > 0
        ? `: ${names.join(", ")}`
        : " (entries could not be enumerated)";
    notices.push({
      code: "MANUAL_STEP",
      harness: "all",
      flag: "externalSkills",
      instruction: `Install external skills manually from ${file.path}${label}. Forge does not install external skills.`,
    });
  }
  return notices;
}

export function planTargetPaths(
  bundle: CompiledSystemBundle,
  instructions: readonly RenderedFile[],
  mcp: readonly RenderedServers[],
  previous?: AppliedStateRecord,
  linkedClaudeSkills?: LinkedClaudeSkills,
): string[] {
  const prevOwned = Object.keys(previous?.files ?? {}).filter(
    (path) =>
      path in MCP_KEY_BY_PATH ||
      (isRemovableStandalonePath(path) &&
        !isLinkedClaudeSkillPath(path, linkedClaudeSkills)),
  );
  return [
    ...new Set([
      ...instructions.map(({ path }) => path),
      ...bundleStandaloneTargets(bundle, linkedClaudeSkills).map(
        ({ path }) => path,
      ),
      ...mcp.map(({ path }) => path),
      ...hygieneTargetPaths(bundle),
      ...prevOwned,
    ]),
  ].sort();
}

export const MCP_KEY_BY_PATH: Readonly<Record<string, readonly string[]>> = {
  ".claude.json": ["mcpServers"],
  ".codex/config.toml": ["mcp_servers"],
  ".config/opencode/opencode.json": ["mcp", "servers"],
  ".gemini/config/mcp_config.json": ["mcpServers"],
  ".pi/agent/mcp.json": ["mcpServers"],
  ".hermes/config.yaml": ["mcp_servers"],
};

const TOML_MCP_TABLE =
  /^\s*\[{1,2}\s*(?:"mcp_servers"|'mcp_servers'|mcp_servers)(?:\s*\.|\s*\])/;
const TOML_MCP_KEY =
  /^\s*(?:"mcp_servers"|'mcp_servers'|mcp_servers)\s*(?:\.|=)/;

function hasUnownedTomlMcp(
  text: string | undefined,
  found: { readonly from: number; readonly to: number } | undefined,
): boolean {
  if (!text) return false;
  const outside = found
    ? `${text.slice(0, found.from)}\n${text.slice(found.to)}`
    : text;
  return outside
    .split(/\r?\n/)
    .some((line) => TOML_MCP_TABLE.test(line) || TOML_MCP_KEY.test(line));
}

export function removeManagedBlock(
  text: string,
  found: { readonly from: number; readonly to: number },
): string {
  const before = text.slice(0, found.from).replace(/\n+$/, "");
  const after = text.slice(found.to).replace(/^\n+/, "");
  if (!before && !after) return "";
  if (!before) return `${after.trimEnd()}\n`;
  if (!after) return `${before}\n`;
  return `${before}\n\n${after.trimEnd()}\n`;
}

export function deleteNestedKey(
  root: Record<string, unknown>,
  key: readonly string[],
): Record<string, unknown> {
  const [head, ...rest] = key;
  if (head === undefined || !(head in root)) return root;
  if (rest.length === 0) {
    const copy = { ...root };
    delete copy[head];
    return copy;
  }
  const child = root[head];
  if (typeof child !== "object" || child === null || Array.isArray(child))
    return root;
  return {
    ...root,
    [head]: deleteNestedKey(child as Record<string, unknown>, rest),
  };
}

export function planKeyStates(options: {
  readonly bundle: CompiledSystemBundle;
  readonly mcp: readonly RenderedServers[];
  readonly previous: AppliedStateRecord | undefined;
  readonly writes: readonly PlannedWrite[];
  readonly codec: ConfigCodecPort;
}): ReadonlyMap<string, readonly JournalKeyValue[]> {
  const roots = new Map<string, Map<string, readonly string[]>>();
  const add = (path: string, key: readonly string[]) => {
    const forPath = roots.get(path) ?? new Map<string, readonly string[]>();
    forPath.set(JSON.stringify(key), key);
    roots.set(path, forPath);
  };
  for (const entry of options.mcp) add(entry.path, entry.key);
  for (const patch of renderHygiene(options.bundle).patches)
    add(patch.path, patch.key);
  const active = new Set(options.mcp.map(({ path }) => path));
  for (const [path, key] of Object.entries(MCP_KEY_BY_PATH))
    if (!active.has(path) && options.previous?.files[path] !== undefined)
      add(path, key);
  const result = new Map<string, readonly JournalKeyValue[]>();
  for (const write of options.writes) {
    if (write.kind !== "json-keys" && write.kind !== "yaml-keys") continue;
    const keys = [...(roots.get(write.path)?.values() ?? [])];
    const afterText = decodeUtf8(write.content);
    const afterDoc =
      afterText === undefined
        ? undefined
        : parseSettingsDoc(
            afterText,
            write.kind === "yaml-keys",
            options.codec,
          );
    if (keys.length === 0 || !afterDoc) continue;
    const states = keys.flatMap((key) => {
      const after = readNestedKey(afterDoc, key);
      return after.ok
        ? [
            {
              key,
              present: after.value !== undefined,
              value: after.value ?? null,
            },
          ]
        : [];
    });
    states.sort((a, b) =>
      JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)),
    );
    if (states.length > 0) result.set(write.path, states);
  }
  return result;
}

export function planApply(options: {
  readonly bundle: CompiledSystemBundle;
  readonly instructions: readonly RenderedFile[];
  readonly mcp: readonly RenderedServers[];
  readonly requiredVariables: readonly string[];
  readonly envPresent: ReadonlySet<string>;
  readonly existing: ReadonlyMap<string, Uint8Array | "unreadable">;
  readonly previous: AppliedStateRecord | undefined;
  readonly codec: ConfigCodecPort;
  readonly linkedClaudeSkills?: LinkedClaudeSkills;
}): ApplyPlanResult {
  const {
    bundle,
    instructions,
    mcp,
    requiredVariables,
    envPresent,
    existing,
    previous,
    codec,
    linkedClaudeSkills,
  } = options;
  const refusals: PlanRefusal[] = [];
  const writes: PlannedWrite[] = [];
  const ownership: Record<string, string> = {};
  const hygiene = renderHygiene(bundle);
  const refuse = (code: PlanRefusal["code"], path: string, message: string) =>
    refusals.push({ code, path, message });

  for (const variable of requiredVariables) {
    if (!envPresent.has(variable))
      refuse("ENV_MISSING", variable, "Required HTTP MCP variable is not set.");
  }

  const readEntry = (path: string) => {
    const entry = existing.get(path);
    if (entry !== "unreadable") return { ok: true as const, bytes: entry };
    refuse(
      "TARGET_UNREADABLE",
      path,
      "Target file is a link, special file, or unreadable.",
    );
    return { ok: false as const };
  };

  const addStandalone = (path: string, content: Uint8Array): void => {
    const cur = readEntry(path);
    if (!cur.ok) return;
    const afterSha256 = digestBytes(content);
    const beforeSha256 = cur.bytes ? digestBytes(cur.bytes) : undefined;
    if (
      beforeSha256 !== undefined &&
      beforeSha256 !== afterSha256 &&
      beforeSha256 !== previous?.files[path]
    ) {
      refuse(
        "DRIFT_LOCAL_EDIT",
        path,
        "Local file has unowned edits; reconcile before applying.",
      );
      return;
    }
    ownership[path] = afterSha256;
    writes.push({
      path,
      kind: "standalone",
      changed: beforeSha256 !== afterSha256,
      beforeSha256,
      afterSha256,
      ownershipDigest: afterSha256,
      content,
    });
  };

  const addBlock = (
    path: string,
    blockContent: string,
    start: string,
    end: string,
    checkTomlMcp = false,
  ): void => {
    const cur = readEntry(path);
    if (!cur.ok) return;
    const text = cur.bytes ? decodeUtf8(cur.bytes) : undefined;
    if (cur.bytes !== undefined && text === undefined) {
      refuse("FILE_INVALID", path, "Shared target file must be valid UTF-8.");
      return;
    }
    const match =
      text === undefined
        ? ({ kind: "absent" } as const)
        : findManagedBlock(text, start, end);
    if (match.kind === "invalid") {
      refuse(
        "FILE_INVALID",
        path,
        "Shared target file contains malformed managed markers.",
      );
      return;
    }
    if (
      checkTomlMcp &&
      hasUnownedTomlMcp(text, match.kind === "found" ? match : undefined)
    ) {
      refuse(
        "DRIFT_LOCAL_EDIT",
        path,
        "Existing TOML file defines mcp_servers outside the managed block.",
      );
      return;
    }
    const nextBlock = `${blockContent.trimEnd()}\n`;
    const nextOwned = digestBytes(encoder.encode(nextBlock));
    const curOwned =
      match.kind === "found"
        ? digestBytes(encoder.encode(match.block))
        : undefined;
    if (
      curOwned !== undefined &&
      curOwned !== nextOwned &&
      curOwned !== previous?.files[path]
    ) {
      refuse(
        "DRIFT_LOCAL_EDIT",
        path,
        "Managed block has unowned edits; reconcile before applying.",
      );
      return;
    }
    const changed = curOwned !== nextOwned;
    const nextBytes =
      changed || cur.bytes === undefined
        ? encoder.encode(
            spliceManagedBlock(
              text,
              nextBlock,
              match.kind === "found" ? match : undefined,
            ),
          )
        : cur.bytes;
    const beforeSha256 = cur.bytes ? digestBytes(cur.bytes) : undefined;
    ownership[path] = nextOwned;
    writes.push({
      path,
      kind: "block",
      changed,
      beforeSha256,
      afterSha256: digestBytes(nextBytes),
      ownershipDigest: nextOwned,
      content: nextBytes,
    });
  };

  for (const file of instructions) {
    if (file.owns === "block")
      addBlock(file.path, file.content, BLOCK_START, BLOCK_END);
    else addStandalone(file.path, encoder.encode(file.content));
  }
  for (const target of bundleStandaloneTargets(bundle, linkedClaudeSkills))
    addStandalone(target.path, target.content);

  for (const entry of mcp) {
    if (entry.path.endsWith(".toml")) {
      addBlock(
        entry.path,
        renderTomlServers(entry.servers),
        TOML_BLOCK_START,
        TOML_BLOCK_END,
        true,
      );
      continue;
    }
    const cur = readEntry(entry.path);
    if (!cur.ok) continue;
    const isYaml = entry.path.endsWith(".yaml");
    const text = cur.bytes ? decodeUtf8(cur.bytes) : undefined;
    if (cur.bytes !== undefined && text === undefined) {
      refuse("FILE_INVALID", entry.path, "MCP settings must be valid UTF-8.");
      continue;
    }
    const doc = parseSettingsDoc(text, isYaml, codec);
    const nested = doc ? readNestedKey(doc, entry.key) : undefined;
    if (!doc || !nested?.ok) {
      refuse("FILE_INVALID", entry.path, "MCP settings could not be parsed.");
      continue;
    }
    const nextOwned = digestValue(entry.servers);
    const curOwned =
      nested.value === undefined ? undefined : digestValue(nested.value);
    if (
      curOwned !== undefined &&
      curOwned !== nextOwned &&
      curOwned !== previous?.files[entry.path]
    ) {
      refuse(
        "DRIFT_LOCAL_EDIT",
        entry.path,
        "MCP settings section has unowned edits; reconcile before applying.",
      );
      continue;
    }
    const changed = curOwned !== nextOwned;
    const nextBytes =
      changed || cur.bytes === undefined
        ? encoder.encode(
            formatSettingsDoc(
              writeNestedKey(doc, entry.key, entry.servers),
              text,
              isYaml,
              entry.key,
              entry.servers,
              codec,
            ),
          )
        : cur.bytes;
    const beforeSha256 = cur.bytes ? digestBytes(cur.bytes) : undefined;
    ownership[entry.path] = nextOwned;
    writes.push({
      path: entry.path,
      kind: isYaml ? "yaml-keys" : "json-keys",
      changed,
      beforeSha256,
      afterSha256: digestBytes(nextBytes),
      ownershipDigest: nextOwned,
      content: nextBytes,
    });
  }

  const activeMcpPaths = new Set(mcp.map(({ path }) => path));
  for (const [path, prevOwned] of Object.entries(previous?.files ?? {})) {
    const key = MCP_KEY_BY_PATH[path];
    if (!key || activeMcpPaths.has(path)) continue;
    const cur = readEntry(path);
    if (!cur.ok || cur.bytes === undefined) continue;
    const text = decodeUtf8(cur.bytes);
    if (text === undefined) {
      refuse("FILE_INVALID", path, "MCP settings must be valid UTF-8.");
      continue;
    }
    const beforeSha256 = digestBytes(cur.bytes);
    if (path.endsWith(".toml")) {
      const match = findManagedBlock(text, TOML_BLOCK_START, TOML_BLOCK_END);
      if (match.kind === "invalid") {
        refuse("FILE_INVALID", path, "TOML file contains malformed markers.");
        continue;
      }
      if (match.kind === "absent") continue;
      if (digestBytes(encoder.encode(match.block)) !== prevOwned) {
        refuse(
          "DRIFT_LOCAL_EDIT",
          path,
          "Managed block has unowned edits; reconcile before removing.",
        );
        continue;
      }
      const nextBytes = encoder.encode(removeManagedBlock(text, match));
      const afterSha256 = digestBytes(nextBytes);
      writes.push({
        path,
        kind: "block",
        changed: beforeSha256 !== afterSha256,
        beforeSha256,
        afterSha256,
        ownershipDigest: afterSha256,
        content: nextBytes,
      });
      continue;
    }
    const isYaml = path.endsWith(".yaml");
    const doc = parseSettingsDoc(text, isYaml, codec);
    const nested = doc ? readNestedKey(doc, key) : undefined;
    if (!doc || !nested?.ok) {
      refuse("FILE_INVALID", path, "MCP settings could not be parsed.");
      continue;
    }
    if (nested.value === undefined) continue;
    if (digestValue(nested.value) !== prevOwned) {
      refuse(
        "DRIFT_LOCAL_EDIT",
        path,
        "MCP settings section has unowned edits; reconcile before removing.",
      );
      continue;
    }
    const nextDoc = deleteNestedKey(doc, key);
    const nextText = isYaml
      ? codec.edit
        ? codec.edit(text, [{ path: key }]).text
        : codec.encode(nextDoc)
      : `${JSON.stringify(nextDoc, null, 2)}\n`;
    const nextBytes = encoder.encode(nextText);
    const afterSha256 = digestBytes(nextBytes);
    writes.push({
      path,
      kind: isYaml ? "yaml-keys" : "json-keys",
      changed: beforeSha256 !== afterSha256,
      beforeSha256,
      afterSha256,
      ownershipDigest: afterSha256,
      content: nextBytes,
    });
  }

  const hygieneByPath = new Map<string, HygienePatch[]>();
  for (const patch of hygiene.patches) {
    const group = hygieneByPath.get(patch.path) ?? [];
    group.push(patch);
    hygieneByPath.set(patch.path, group);
  }

  const parseHygieneDoc = (
    path: string,
    bytes: Uint8Array | undefined,
    isYaml: boolean,
  ): { text: string | undefined; doc: Record<string, unknown> } | undefined => {
    const text = bytes ? decodeUtf8(bytes) : undefined;
    if (bytes !== undefined && text === undefined) {
      refuse("FILE_INVALID", path, "Hygiene settings must be valid UTF-8.");
      return undefined;
    }
    const doc = parseSettingsDoc(text, isYaml, codec);
    if (!doc) {
      refuse("FILE_INVALID", path, "Hygiene settings could not be parsed.");
      return undefined;
    }
    return { text, doc };
  };

  for (const [path, patches] of hygieneByPath) {
    if (refusals.some((refusal) => refusal.path === path)) continue;
    const cur = readEntry(path);
    if (!cur.ok) continue;
    const isYaml = path.endsWith(".yaml");
    const original = parseHygieneDoc(path, cur.bytes, isYaml);
    if (!original) continue;
    const writeIndex = writes.findIndex((write) => write.path === path);
    const planned = writeIndex >= 0 ? writes[writeIndex] : undefined;
    const baseBytes = planned?.content ?? cur.bytes;
    const base = parseHygieneDoc(path, baseBytes, isYaml);
    if (!base) continue;

    const ownedDigests = new Map<string, string>();
    const edits: { path: readonly string[]; value?: unknown }[] = [];
    let nextDoc = base.doc;
    let invalidShape = false;
    let drifted = false;
    for (const patch of patches) {
      const id = `${patch.harness}.${patch.flag}.${patch.key.join(".")}`;
      const beforeNested = readNestedKey(original.doc, patch.key);
      if (!beforeNested.ok) {
        invalidShape = true;
        break;
      }
      let managedPresent: boolean;
      let beforeState: unknown;
      let afterState: unknown;
      if (patch.kind === "value") {
        managedPresent = beforeNested.value !== undefined;
        beforeState = managedPresent ? beforeNested.value : null;
        afterState = patch.action === "set" ? patch.value : null;
      } else {
        const beforeList = readToolList(beforeNested.value, patch.tool);
        if (beforeList.kind === "invalid") {
          invalidShape = true;
          break;
        }
        managedPresent = beforeList.state.relevant;
        beforeState = beforeList.state.enabled;
        afterState = patch.action === "set";
      }
      const beforeOwned = digestValue(beforeState);
      const afterOwned = digestValue(afterState);
      const previousOwned = previous?.files[hygieneOwnershipKey(path, id)];
      if (
        cur.bytes !== undefined &&
        (managedPresent || previousOwned !== undefined) &&
        beforeOwned !== afterOwned &&
        beforeOwned !== previousOwned
      ) {
        drifted = true;
        break;
      }
      ownedDigests.set(id, afterOwned);

      const nested = readNestedKey(nextDoc, patch.key);
      if (!nested.ok) {
        invalidShape = true;
        break;
      }
      if (patch.kind === "value") {
        if (patch.action === "set") {
          nextDoc = writeNestedKey(nextDoc, patch.key, patch.value);
          edits.push({ path: patch.key, value: patch.value });
        } else {
          nextDoc = deleteNestedKey(nextDoc, patch.key);
          edits.push({ path: patch.key });
        }
        continue;
      }
      if (patch.action === "unset" && nested.value === undefined) continue;
      const list = readToolList(nested.value, patch.tool);
      if (list.kind === "invalid") {
        invalidShape = true;
        break;
      }
      const nextList = patchToolList(
        list.state,
        patch.tool,
        patch.action === "set",
      );
      const value = [...nextList];
      nextDoc = writeNestedKey(nextDoc, patch.key, value);
      edits.push({ path: patch.key, value });
    }
    if (invalidShape) {
      refuse(
        "FILE_INVALID",
        path,
        "Hygiene settings key has an unexpected shape.",
      );
      continue;
    }
    if (drifted) {
      refuse(
        "DRIFT_LOCAL_EDIT",
        path,
        "Hygiene settings have unowned edits; reconcile before applying.",
      );
      continue;
    }

    const semanticChanged = digestValue(nextDoc) !== digestValue(base.doc);
    if (baseBytes === undefined && !semanticChanged) continue;
    let nextBytes = baseBytes;
    if (semanticChanged || nextBytes === undefined) {
      let nextText: string;
      if (!isYaml) nextText = `${JSON.stringify(nextDoc, null, 2)}\n`;
      else if (
        base.text !== undefined &&
        base.text.trim() !== "" &&
        codec.edit !== undefined
      )
        nextText = codec.edit(base.text, edits).text;
      else nextText = codec.encode(nextDoc);
      nextBytes = encoder.encode(nextText);
    }
    if (nextBytes === undefined) continue;

    const beforeSha256 = cur.bytes ? digestBytes(cur.bytes) : undefined;
    const afterSha256 = digestBytes(nextBytes);
    for (const [id, digest] of ownedDigests)
      ownership[hygieneOwnershipKey(path, id)] = digest;
    const nextWrite: PlannedWrite = {
      path,
      kind: planned?.kind ?? (isYaml ? "yaml-keys" : "json-keys"),
      changed: beforeSha256 !== afterSha256,
      beforeSha256,
      afterSha256,
      ownershipDigest: planned?.ownershipDigest ?? digestBytes(nextBytes),
      content: nextBytes,
    };
    if (writeIndex >= 0) writes[writeIndex] = nextWrite;
    else writes.push(nextWrite);
  }

  const activePaths = new Set<string>([
    ...instructions.map(({ path }) => path),
    ...bundleStandaloneTargets(bundle, linkedClaudeSkills).map(
      ({ path }) => path,
    ),
    ...mcp.map(({ path }) => path),
    ...hygiene.patches.map(({ path }) => path),
  ]);
  for (const [path, prevOwned] of Object.entries(previous?.files ?? {})) {
    if (
      activePaths.has(path) ||
      !isRemovableStandalonePath(path) ||
      isLinkedClaudeSkillPath(path, linkedClaudeSkills)
    )
      continue;
    const cur = readEntry(path);
    if (!cur.ok || cur.bytes === undefined) continue;
    const beforeSha256 = digestBytes(cur.bytes);
    if (beforeSha256 !== prevOwned) {
      refuse(
        "DRIFT_LOCAL_EDIT",
        path,
        "Local file has unowned edits; reconcile before removing.",
      );
      continue;
    }
    writes.push({
      path,
      kind: "standalone",
      action: "delete",
      changed: true,
      beforeSha256,
      afterSha256: beforeSha256,
      ownershipDigest: beforeSha256,
      content: new Uint8Array(),
    });
  }

  if (refusals.length > 0) return { ok: false, refusals };
  const sections = sectionDigests(bundle);
  return {
    ok: true,
    writes,
    sections,
    changedSections: computeChangedSections(
      bundle,
      previous?.sections,
      sections,
    ),
    ownership,
    notices: [...hygiene.notices, ...externalSkillNotices(bundle)],
  };
}
