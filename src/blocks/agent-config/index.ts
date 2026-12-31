import type { RoutingScope, RoutingPolicy } from "../../contract/routing.ts";
import { requireRouting } from "../../registration.ts";
import type { JsonSchema } from "../../contract/schema.ts";
import { digestBytes, digestValue } from "../../core/config/pointer.ts";
import type { ConfigCodecPort } from "../../ports/config-codec.ts";
import {
  BLOCKS_SCHEMA,
  HARNESSES,
  MANIFEST_SCHEMA,
  MCP_SCHEMA,
  SECRETS_SCHEMA,
  skillSchema,
} from "./schemas.ts";
import { FORGE_MANDATE } from "./mandate.ts";
import {
  checkReferences,
  scanText,
  type ConfigProblem,
} from "../../contract/secrets.ts";
import { deniedProviderUses, parseSource, readSources } from "./source.ts";

export const MANIFEST_PATH = "agent-config.yaml";
const EXTERNAL_SKILLS_PATH = "skills/external.json";
const SECRETS_PATH = "secrets/schema.json";
const OPTIONAL_ROUTING = ["routing/data-policy.json", "routing/objective.json"];

export interface HarnessHygieneFlags {
  readonly disableBuiltinMemory?: boolean;
  readonly enableCodeMode?: boolean;
  readonly enableToolSearch?: boolean;
}

export type HarnessHygiene = HarnessHygieneFlags & {
  readonly overrides?: Readonly<Record<string, HarnessHygieneFlags>>;
};

export interface AgentConfigManifest {
  readonly schemaVersion: "forge.agent-config/1";
  readonly profile: {
    readonly name: string;
    readonly dataRule: "zdr" | "discount";
    readonly deniedProviders?: readonly string[];
    readonly harnesses: readonly string[];
    readonly forgeMandate?: boolean;
    readonly instructions?: readonly string[];
    readonly routing?: string;
    readonly routingScope?: RoutingScope;
    readonly skills?: readonly string[];
    readonly mcp?: string;
    readonly workflows?: readonly string[];
    readonly hooks?: readonly string[];
    readonly blocks?: string;
    readonly secretBlock?: {
      readonly provider: "doppler" | "deadbolt";
      readonly project?: string;
      readonly config?: string;
      readonly experimental?: true;
    };
  };
  readonly budgets?: Readonly<Record<string, number>>;
  readonly harnessHygiene?: HarnessHygiene;
}

export interface BundleFile {
  readonly path: string;
  readonly digest: string;
  readonly content: Uint8Array;
}

export interface BundleSkill {
  readonly name: string;
  readonly description: string;
  readonly files: readonly BundleFile[];
}

export type McpServer = { readonly harnesses?: readonly string[] } & (
  | {
      readonly command:
        | string
        | Readonly<Partial<Record<"linux" | "darwin" | "win32", string>>>;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    }
  | {
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    }
);

export interface ListedBlock {
  readonly id: string;
  readonly package: string;
  readonly version: string;
  readonly digest: string;
  readonly effects: readonly string[];
}

export interface CompiledSystemBundle {
  readonly manifest: AgentConfigManifest;
  readonly routingPolicy: RoutingPolicy;
  readonly routing: readonly BundleFile[];
  readonly instructions: readonly BundleFile[];
  readonly skills: readonly BundleSkill[];
  readonly externalSkills: readonly BundleFile[];
  readonly mcp: readonly BundleFile[];
  readonly workflows: readonly BundleFile[];
  readonly hooks: readonly BundleFile[];
  readonly secrets: readonly BundleFile[];
  readonly mcpServers: Readonly<Record<string, McpServer>>;
  readonly secretVariables: Readonly<Record<string, string>>;
  readonly listedBlocks: readonly ListedBlock[];
  readonly secretRefs: readonly string[];
  readonly bundleDigest: string;
}

export type CompileResult =
  | { readonly ok: true; readonly bundle: CompiledSystemBundle }
  | { readonly ok: false; readonly problems: readonly ConfigProblem[] };

export function compileBundle(
  files: ReadonlyMap<string, Uint8Array>,
  codec: ConfigCodecPort,
): CompileResult {
  const { sources, problems: found } = readSources(files);
  if (found.length > 0) return { ok: false, problems: found };
  const problems: ConfigProblem[] = [];
  const parse = (
    path: string,
    schema: JsonSchema,
    text = sources.get(path)?.text,
  ): unknown => {
    const parsed = parseSource(path, text, schema, codec);
    if (parsed.ok) return parsed.value;
    for (const problem of parsed.problems)
      problems.push(
        schema === MCP_SCHEMA && /\/harnesses(?:\/\d+)?$/.test(problem.at)
          ? {
              ...problem,
              message: `Choose one or more distinct harnesses from ${HARNESSES.join(", ")}.`,
            }
          : problem,
      );
    return undefined;
  };

  const decoded = parse(MANIFEST_PATH, MANIFEST_SCHEMA);
  if (decoded === undefined) return { ok: false, problems };
  const manifest = decoded as AgentConfigManifest;
  const { profile } = manifest;
  if (profile.deniedProviders && !profile.routingScope) requireRouting();
  if (profile.routingScope && profile.deniedProviders)
    problems.push(
      ...requireRouting().deniedPlacements(
        profile.routingScope,
        profile.deniedProviders,
        MANIFEST_PATH,
      ),
    );
  const refs = new Set<string>();
  const values = new Map<string, unknown>();

  const take = (paths: readonly string[]): BundleFile[] =>
    paths.flatMap((path) => {
      const content = sources.get(path)?.content;
      if (content) return [{ path, digest: digestBytes(content), content }];
      const message = "The manifest names a missing file.";
      problems.push({ code: "FILE_MISSING", path, at: "", message });
      return [];
    });
  const present = (path: string): string[] => (sources.has(path) ? [path] : []);
  const structured = (
    paths: readonly string[],
    schema: JsonSchema,
  ): BundleFile[] => {
    for (const path of paths.flatMap(present)) {
      const value = parse(path, schema);
      values.set(path, value);
      problems.push(...checkReferences(path, value, profile.name, refs));
      if (path === profile.routing)
        problems.push(
          ...deniedProviderUses(path, value, profile.deniedProviders ?? []),
        );
    }
    return take(paths);
  };
  const readSkill = (folder: string): BundleSkill => {
    const main = `${folder}/SKILL.md`;
    const name = folder.slice("skills/".length);
    const text = sources.get(main)?.text ?? "";
    const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text)?.[1] ?? "";
    const fields = parse(main, skillSchema(name), header) ?? {};
    problems.push(...scanText(main, JSON.stringify(fields), true));
    const { description = "" } = fields as { description?: string };
    const inside = [...sources.keys()].filter((path) =>
      path.startsWith(`${folder}/`),
    );
    return { name, description, files: take(inside.sort()) };
  };
  const folders = new Set(
    (profile.skills ?? []).flatMap((entry) =>
      entry === "skills/*"
        ? [...sources.keys()].flatMap(
            (path) => /^skills\/[^/]+(?=\/)/.exec(path) ?? [],
          )
        : [entry],
    ),
  );

  problems.push(
    ...checkReferences(MANIFEST_PATH, manifest, profile.name, refs),
  );
  const instructions = take(profile.instructions ?? []);
  if (profile.forgeMandate) {
    const content = new TextEncoder().encode(FORGE_MANDATE);
    instructions.push({
      path: "builtin/forge-mandate.md",
      content,
      digest: digestBytes(content),
    });
  }
  const contents = {
    routing: [
      ...structured(profile.routing ? [profile.routing] : [], true),
      ...structured(OPTIONAL_ROUTING.flatMap(present), true),
    ],
    instructions: [
      ...instructions,
      ...take(
        profile.harnesses.flatMap((harness) =>
          present(`instructions/harnesses/${harness}.md`),
        ),
      ),
    ],
    skills: [...folders].sort().map(readSkill),
    externalSkills: structured(present(EXTERNAL_SKILLS_PATH), true),
    mcp: structured(profile.mcp ? [profile.mcp] : [], MCP_SCHEMA),
    workflows: take(profile.workflows ?? []),
    hooks: take(profile.hooks ?? []),
    secrets: structured(present(SECRETS_PATH), SECRETS_SCHEMA),
    ...(profile.blocks && {
      blocks: structured([profile.blocks], BLOCKS_SCHEMA),
    }),
  };
  const { blocks: listedBlocks = [] } = (values.get(profile.blocks ?? "") ??
    {}) as { blocks?: readonly ListedBlock[] };
  for (const [index, { id }] of listedBlocks.entries()) {
    if (listedBlocks.findIndex((block) => block.id === id) === index) continue;
    const [path, at] = [profile.blocks!, `/blocks/${index}/id`];
    const message = "This block id is listed more than once.";
    problems.push({ code: "FILE_INVALID", path, at, message });
  }
  if (problems.length > 0) return { ok: false, problems };

  const routingPolicy = profile.routing
    ? requireRouting().validateRoutingPolicy(
        values.get(profile.routing),
        profile.routing,
      )
    : ({ available: false } as const);
  if ("code" in routingPolicy) return { ok: false, problems: [routingPolicy] };
  const { mcpServers = {} } = (values.get(profile.mcp ?? "") ?? {}) as {
    mcpServers?: CompiledSystemBundle["mcpServers"];
  };
  const { variables = {} } = (values.get(SECRETS_PATH) ?? {}) as {
    variables?: CompiledSystemBundle["secretVariables"];
  };
  const sections = Object.entries(contents).map(([name, section]) => [
    name,
    section.map((item) =>
      ("files" in item ? item.files : [item]).map(({ path, digest }) => [
        path,
        digest,
      ]),
    ),
  ]);
  return {
    ok: true,
    bundle: {
      manifest,
      ...contents,
      routingPolicy,
      mcpServers,
      secretVariables: variables,
      listedBlocks,
      secretRefs: [...refs].sort(),
      bundleDigest: digestValue({ manifest, sections }),
    },
  };
}
