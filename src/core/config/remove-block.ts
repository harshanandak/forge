import { ForgeFailure } from "../../contract/failure.ts";
import { renamedOperation } from "../../contract/mcp.ts";
import type { BlockInstance, BlockSource } from "../../generated/types.ts";
import type { BlockLookup } from "./document.ts";
import {
  formatPointer,
  getIn,
  isObject,
  isPrefix,
  type JsonObject,
  toPointer,
} from "./pointer.ts";

export interface TakenBlock {
  readonly source: BlockSource;
  readonly operationsKnown: boolean;
}

function operationNames(
  name: string,
  instance: unknown,
  lookup: BlockLookup,
): readonly string[] | undefined {
  try {
    const { source, rename } = instance as BlockInstance;
    const ops = lookup.blockManifest?.(name, source)?.operations;
    return ops && Object.keys(ops).map((op) => renamedOperation(op, rename));
  } catch {
    return undefined;
  }
}

const pointsInto = (path: string, name: string): boolean =>
  isPrefix(["blocks", name], toPointer(path) ?? []);

function runsForge(words: readonly string[], nouns: ReadonlySet<string>) {
  return words.some(
    (word, i) => /(?:^|\/)forge$/.test(word) && nouns.has(words[i + 1] ?? ""),
  );
}

function referencesTo(
  document: JsonObject,
  name: string,
  operations: readonly string[] | undefined,
): string[] {
  const nouns = new Set([
    name,
    ...(operations ?? []).map((op) => op.split(".")[0]!),
  ]);
  const namesPart = (text: string): boolean =>
    (text.startsWith("/") && pointsInto(text, name)) ||
    (operations?.includes(text) ?? text.startsWith(`${name}.`));
  const found = new Set<string>();
  const walk = (value: unknown, path: readonly string[]): void => {
    if (typeof value === "string") {
      if (
        value === name ||
        namesPart(value) ||
        runsForge(value.split(/\s+/), nouns)
      )
        found.add(formatPointer(path));
    } else if (Array.isArray(value)) {
      if (runsForge(value.map(String), nouns)) found.add(formatPointer(path));
      else value.forEach((item, i) => walk(item, [...path, String(i)]));
    } else if (isObject(value))
      for (const [key, child] of Object.entries(value)) {
        const law = path[0] === "laws" && path[2] === "requires";
        if (namesPart(key) || (law && pointsInto(key, name)))
          found.add(formatPointer([...path, key]));
        walk(child, [...path, key]);
      }
  };
  for (const other of Object.keys(getIn(document, ["blocks"]) as JsonObject))
    if (other !== name)
      for (const key of ["bind", "config"]) {
        const path = ["blocks", other, key];
        walk(getIn(document, path), path);
      }
  for (const key of ["values", "laws"]) walk(document[key], [key]);
  return [...found].sort();
}

export function takeOutBlock(
  document: JsonObject,
  name: string,
  revision: string,
  lookup: BlockLookup,
): TakenBlock {
  const blocks = isObject(document.blocks) ? document.blocks : {};
  const instance = getIn(blocks, [name]);
  const source = getIn(instance, ["source"]) ?? lookup.builtinSource?.(name);
  if (isObject(source) && Object.hasOwn(source, "builtin")) {
    const off = {
      patch: [{ op: "set", path: `/blocks/${name}/enabled`, value: false }],
      expectRevision: revision,
    };
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: `${name} is built into Forge, so it cannot be removed. Turn it off instead.`,
      retry: "never",
      repair: `forge config apply --input '${JSON.stringify(off)}'`,
    });
  }
  if (instance === undefined) {
    const observed = Object.keys(blocks).sort();
    throw new ForgeFailure({
      code: "NOT_FOUND",
      message: `No configured block is named ${JSON.stringify(name)}. Configured blocks: ${observed.join(", ") || "none"}.`,
      retry: "never",
      observed,
    });
  }
  const operations = operationNames(name, instance, lookup);
  const references = referencesTo(document, name, operations);
  if (references.length > 0)
    throw new ForgeFailure({
      code: "INPUT_CONFLICT",
      message: `The config still names ${name} at ${references.join(", ")}. Change those entries first.`,
      retry: "never",
      observed: references,
    });
  delete blocks[name];
  if (isObject(document.owners)) {
    for (const pointer of Object.keys(document.owners))
      if (pointsInto(pointer, name)) delete document.owners[pointer];
    if (Object.keys(document.owners).length === 0) delete document.owners;
  }
  return {
    source: source as BlockSource,
    operationsKnown: operations !== undefined,
  };
}
