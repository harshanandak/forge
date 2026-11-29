import { cliOperation, renamedOperation } from "../contract/mcp.ts";
import { nounCollisions, parseOperationName } from "../contract/naming.ts";
import { DEFAULT_CAPTURE_LIMITS } from "../core/catalog/index.ts";
import type {
  BlockInstance,
  BlockManifest,
  BlockSource,
  ConfigDocument,
} from "../generated/types.ts";
import { validateBlockManifest } from "../generated/validators.ts";
import { blockCapture, resolveConfiguredBlock } from "./capture.ts";
import { REPORT_SOURCE } from "./reports.ts";

const REPORT_NOUN = "report";
type Reservations = Map<string, Set<string>>;

function isReportNoun(noun: string): boolean {
  return nounCollisions([REPORT_NOUN, noun]).length > 0;
}

function reserve(owners: Reservations, noun: string, name: string): void {
  if (!isReportNoun(noun)) return;
  const names = owners.get(noun) ?? new Set<string>();
  names.add(name);
  owners.set(noun, names);
}

export function reserveConfiguredReports(
  blocks: ConfigDocument["blocks"],
): Reservations {
  const owners: Reservations = new Map();
  for (const [name, instance] of Object.entries(blocks)) {
    if (
      name === REPORT_NOUN ||
      ("builtin" in instance.source &&
        instance.source.builtin === REPORT_SOURCE.builtin)
    )
      reserve(owners, REPORT_NOUN, name);
    if (instance.enabled !== false)
      for (const noun of Object.values(instance.rename ?? {}))
        reserve(owners, noun, name);
  }
  return owners;
}

export function readDeclaredManifest(
  root: string,
  source: BlockSource,
): BlockManifest | undefined {
  try {
    const { value } = blockCapture.open(resolveConfiguredBlock(root, source));
    const bytes = value.read("block.json", DEFAULT_CAPTURE_LIMITS.maxBytes);
    const manifest = validateBlockManifest(
      JSON.parse(new TextDecoder().decode(bytes)) as unknown,
    );
    return manifest.ok ? manifest.value : undefined;
  } catch {
    return undefined;
  }
}

export function declaredCommands(
  manifest: BlockManifest,
  rename: BlockInstance["rename"],
  cli: boolean,
): string[] {
  return Object.entries(manifest.operations).flatMap(
    ([declaredOp, declaration]) => {
      const op = renamedOperation(declaredOp, rename);
      if (!cli) return [op];
      const alias = cliOperation({ op, declaredOp, declaration });
      const noun = parseOperationName(alias)?.noun;
      return alias !== op && noun !== undefined && isReportNoun(noun)
        ? [op, alias]
        : [op];
    },
  );
}

export function reserveDeclaredReports(
  owners: Reservations,
  name: string,
  manifest: BlockManifest,
  rename: BlockInstance["rename"],
): void {
  for (const op of declaredCommands(manifest, rename, true)) {
    const noun = parseOperationName(op)?.noun;
    if (noun !== undefined) reserve(owners, noun, name);
  }
}
