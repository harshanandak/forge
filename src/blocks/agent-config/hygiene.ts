import type { AgentConfigManifest, HarnessHygieneFlags } from "./index.ts";

export const HYGIENE_FLAGS = [
  "disableBuiltinMemory",
  "enableCodeMode",
  "enableToolSearch",
] as const;
export type HygieneFlag = (typeof HYGIENE_FLAGS)[number];

export interface HygieneNotice {
  readonly code: "MANUAL_STEP";
  readonly harness: string;
  readonly flag: HygieneFlag;
  readonly instruction: string;
}

interface HygienePatchBase {
  readonly harness: string;
  readonly flag: HygieneFlag;
  readonly path: string;
  readonly key: readonly string[];
  readonly action: "set" | "unset";
}
export type HygienePatch = HygienePatchBase &
  (
    | { readonly kind: "value"; readonly value: unknown }
    | { readonly kind: "tool-list"; readonly tool: string }
  );

type AllowlistRow =
  | {
      readonly kind: "value";
      readonly path: string;
      readonly key: readonly string[];
      readonly value: unknown;
      readonly falseValue: unknown;
    }
  | {
      readonly kind: "tool-list";
      readonly path: string;
      readonly key: readonly string[];
      readonly tool: string;
    };

const valueRow = (
  path: string,
  key: readonly string[],
  value: unknown,
  falseValue: unknown,
): AllowlistRow => ({ kind: "value", path, key, value, falseValue });
const toolRow = (
  path: string,
  key: readonly string[],
  tool: string,
): AllowlistRow => ({ kind: "tool-list", path, key, tool });

const CLAUDE_FILE = ".claude/settings.json";
const GEMINI_FILE = ".gemini/settings.json";
const PI_FILE = ".pi/agent/settings.json";
const HERMES_FILE = ".hermes/config.yaml";
const PI_TOOLS = ["defaultTools"] as const;

const HARNESS_ORDER =
  "claude codex opencode antigravity pi hermes t3 gemini".split(" ");

const ALLOWLIST: Readonly<
  Record<string, Partial<Record<HygieneFlag, readonly AllowlistRow[]>>>
> = {
  claude: {
    disableBuiltinMemory: [
      valueRow(CLAUDE_FILE, ["autoMemoryEnabled"], false, true),
    ],
    enableCodeMode: [
      valueRow(
        CLAUDE_FILE,
        ["env", "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE"],
        "1",
        "0",
      ),
    ],
    enableToolSearch: [
      valueRow(CLAUDE_FILE, ["env", "ENABLE_TOOL_SEARCH"], "true", "false"),
    ],
  },
  gemini: {
    disableBuiltinMemory: [
      valueRow(GEMINI_FILE, ["experimental", "autoMemory"], false, true),
    ],
  },
  pi: {
    enableCodeMode: [toolRow(PI_FILE, PI_TOOLS, "codemode")],
    enableToolSearch: [toolRow(PI_FILE, PI_TOOLS, "tool_search")],
  },
  hermes: {
    disableBuiltinMemory: [
      valueRow(HERMES_FILE, ["memory", "memory_enabled"], false, true),
      valueRow(HERMES_FILE, ["memory", "user_profile_enabled"], false, true),
    ],
    enableToolSearch: [
      valueRow(HERMES_FILE, ["tools", "tool_search", "enabled"], "on", "off"),
    ],
  },
};

const instruction = (
  harness: string,
  flag: HygieneFlag,
  enabled: boolean,
): string => {
  if (harness === "codex" && flag === "disableBuiltinMemory")
    return `Set features.memories = ${enabled ? "false" : "true"} in ~/.codex/config.toml manually; Forge does not patch TOML settings.`;
  if (harness === "codex" && flag === "enableCodeMode")
    return `Set features.code_mode.enabled = ${enabled} in ~/.codex/config.toml manually; Forge does not patch TOML settings.`;
  return `Adjust ${flag} in ${harness} manually; its official documentation names no exact JSON or YAML settings key Forge can patch.`;
};

export function renderHygiene(bundle: {
  readonly manifest: AgentConfigManifest;
}): {
  readonly patches: readonly HygienePatch[];
  readonly notices: readonly HygieneNotice[];
} {
  const hygiene = bundle.manifest.harnessHygiene;
  if (!hygiene) return { patches: [], notices: [] };
  const globalFlags: HarnessHygieneFlags = hygiene;
  const overrides = hygiene.overrides;
  const selected = new Set(bundle.manifest.profile.harnesses);
  for (const harness of Object.keys(overrides ?? {})) selected.add(harness);
  const patches: HygienePatch[] = [];
  const notices: HygieneNotice[] = [];
  for (const harness of HARNESS_ORDER.filter((name) => selected.has(name))) {
    const local = overrides?.[harness];
    for (const flag of HYGIENE_FLAGS) {
      const effective = local?.[flag] ?? globalFlags[flag];
      if (typeof effective !== "boolean") continue;
      const rows = ALLOWLIST[harness]?.[flag];
      if (!rows) {
        notices.push({
          code: "MANUAL_STEP",
          harness,
          flag,
          instruction: instruction(harness, flag, effective),
        });
        continue;
      }
      for (const row of rows) {
        const base = {
          harness,
          flag,
          path: row.path,
          key: row.key,
          action:
            row.kind === "tool-list" && !effective
              ? ("unset" as const)
              : ("set" as const),
        };
        patches.push(
          row.kind === "tool-list"
            ? { ...base, kind: "tool-list", tool: row.tool }
            : {
                ...base,
                kind: "value",
                value: effective ? row.value : row.falseValue,
              },
        );
      }
    }
  }
  return { patches, notices };
}

export function hygieneTargetPaths(bundle: {
  readonly manifest: AgentConfigManifest;
}): readonly string[] {
  return [...new Set(renderHygiene(bundle).patches.map(({ path }) => path))];
}

export interface ToolListState {
  readonly present: boolean;
  readonly items: readonly string[];
  readonly relevant: boolean;
  readonly enabled: boolean;
}
export type ToolListRead =
  | { readonly kind: "state"; readonly state: ToolListState }
  | { readonly kind: "invalid" };

const PI_DEFAULT_TOOLS = "read bash edit write".split(" ");
const toolEntries = (tool: string) => [tool, `+${tool}`, `-${tool}`];
const isModifier = (item: string) =>
  item.startsWith("+") || item.startsWith("-");

export function readToolList(value: unknown, tool: string): ToolListRead {
  if (value === undefined)
    return {
      kind: "state",
      state: {
        present: false,
        items: [],
        relevant: false,
        enabled: false,
      },
    };
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    return { kind: "invalid" };
  const items = value as readonly string[];
  const entries = toolEntries(tool);
  const hasPlainSelection =
    items.length === 0 || items.some((item) => !isModifier(item));
  let enabled = hasPlainSelection
    ? items.includes(tool)
    : PI_DEFAULT_TOOLS.includes(tool);
  for (const item of items) {
    if (item === `+${tool}`) enabled = true;
    if (item === `-${tool}`) enabled = false;
  }
  return {
    kind: "state",
    state: {
      present: true,
      items,
      relevant: items.some((item) => entries.includes(item)),
      enabled,
    },
  };
}

export function patchToolList(
  state: ToolListState,
  tool: string,
  enabled: boolean,
): readonly string[] {
  if (state.enabled === enabled) return state.items;
  if (!enabled)
    return state.items.length === 0
      ? state.items
      : [...state.items, `-${tool}`];
  if (state.items.length === 0) return state.present ? [tool] : [`+${tool}`];
  return [...state.items, `+${tool}`];
}
