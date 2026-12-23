// Resolve a forge.config/1 composition against the manifests of its blocks: the operation table
// after local renames, noun collisions, and typed slot bindings to compatible providers. Pure data;
// no block code is imported.
import type {
  BlockManifest,
  ConfigDocument,
  ForgeError,
  InterfaceDocument,
  OperationDeclaration,
} from "../generated/types.ts";
import { nounCollisions, parseOperationName } from "./naming.ts";
import { operationTimeoutProblems } from "./operation-timeouts.ts";
import { escapePointer } from "./schema.ts";
import { formatConfigProblem } from "./input-error.ts";
import { interfaceSatisfies, parseInterfaceVersionRef } from "./version.ts";

/** Interfaces core itself provides to every block; `core` is their binding target. */
export const CORE_PROVIDES: readonly string[] = ["forge.state@1.0.0"];
export const CORE_TARGET = "core";

export interface ResolvedOperation {
  /** The name on every surface, after renames. */
  readonly op: string;
  /** The name the block declared, which its permission key keeps. */
  readonly declaredOp: string;
  readonly instance: string;
  readonly blockId: string;
  readonly declaration: OperationDeclaration;
}

export interface SlotBinding {
  readonly instance: string;
  readonly slot: string;
  readonly interface: string;
  /** An instance name, or `core`. */
  readonly provider: string;
}

export interface Composition {
  readonly operations: ReadonlyMap<string, ResolvedOperation>;
  readonly bindings: readonly SlotBinding[];
}

export type CompositionResult =
  | { readonly ok: true; readonly composition: Composition }
  | { readonly ok: false; readonly errors: readonly ForgeError[] };

export function bindingProblems(
  config: ConfigDocument,
  manifests: ReadonlyMap<string, BlockManifest>,
): ForgeError[] {
  return Object.entries(config.blocks).flatMap(([name, instance]) => {
    const manifest = manifests.get(name);
    if (instance.enabled === false || manifest === undefined) return [];
    const slots = (manifest.requires ?? []).map((required) => required.slot);
    return Object.keys(instance.bind ?? {})
      .filter((key) => !slots.includes(key))
      .map((key) => ({
        code: "INPUT_INVALID",
        pointer: `/blocks/${escapePointer(name)}/bind/${escapePointer(key)}`,
        message: formatConfigProblem(
          `blocks.${name}.bind.${key}`,
          `slot "${key}" is not declared by block "${manifest.id}"`,
          `bind one of: ${slots.join(", ") || "none"}, or remove this binding`,
        ),
        retry: "never",
      }));
  });
}

/**
 * `manifests` maps each enabled instance name to its block's manifest. `coreProvides` lists what
 * core supplies; tests and embeddings may narrow it.
 */
export function resolveComposition(
  config: ConfigDocument,
  manifests: ReadonlyMap<string, BlockManifest>,
  coreProvides: readonly string[] = CORE_PROVIDES,
): CompositionResult {
  const errors = operationTimeoutProblems(config, manifests);
  errors.push(...bindingProblems(config, manifests));
  if (errors.length > 0) return { ok: false, errors };
  const operations = new Map<string, ResolvedOperation>();
  const nounOwners = new Map<string, string>();
  const enabled = Object.entries(config.blocks).filter(
    ([, instance]) => instance.enabled !== false,
  );

  for (const [name] of enabled) {
    const manifest = manifests.get(name);
    if (manifest === undefined) {
      errors.push({
        code: "PROVIDER_MISSING",
        message: `no manifest was found for block instance "${name}"`,
        retry: "never",
      });
    }
  }

  for (const [name, instance] of enabled) {
    const manifest = manifests.get(name);
    if (manifest === undefined) continue;
    const declaredNouns = new Set(
      Object.keys(manifest.operations).map((o) => parseOperationName(o)?.noun),
    );
    for (const key of Object.keys(instance.rename ?? {})) {
      if (!declaredNouns.has(key)) {
        errors.push({
          code: "INPUT_INVALID",
          message: `blocks.${name}.rename names the noun "${key}", which block "${manifest.id}" does not declare`,
          retry: "never",
          repair: `rename one of: ${[...declaredNouns].filter((n) => n !== undefined).join(", ")}`,
        });
      }
    }
    // projected noun -> the noun this instance declared under it, to catch renames that land together
    const projected = new Map<string, string>();
    for (const [declaredOp, declaration] of Object.entries(
      manifest.operations,
    )) {
      const parsed = parseOperationName(declaredOp);
      if (parsed === undefined) continue;
      const noun = instance.rename?.[parsed.noun] ?? parsed.noun;
      const op = `${noun}.${parsed.verb}`;
      const owner = nounOwners.get(noun);
      if (owner !== undefined && owner !== name) {
        errors.push({
          code: "NOUN_COLLISION",
          message: `instances "${owner}" and "${name}" both declare the noun "${noun}"`,
          retry: "never",
          repair: `rename one locally: blocks.${name}.rename: { ${parsed.noun}: <new-noun> }`,
        });
        continue;
      }
      const declaredNoun = projected.get(noun);
      if (declaredNoun !== undefined && declaredNoun !== parsed.noun) {
        errors.push({
          code: "NOUN_COLLISION",
          message: `instance "${name}" maps the nouns "${declaredNoun}" and "${parsed.noun}" to the same noun "${noun}"`,
          retry: "never",
          repair: `rename one to a different noun: blocks.${name}.rename: { ${parsed.noun}: <new-noun> }`,
        });
        continue;
      }
      projected.set(noun, parsed.noun);
      nounOwners.set(noun, name);
      operations.set(op, {
        op,
        declaredOp,
        instance: name,
        blockId: manifest.id,
        declaration,
      });
    }
  }
  for (const [first, second] of nounCollisions([...nounOwners.keys()])) {
    if (first === second) continue;
    errors.push({
      code: "NOUN_COLLISION",
      message: `the noun "${second}" extends the noun "${first}"; a noun may not be another noun plus a suffix`,
      retry: "never",
    });
  }

  const bindings: SlotBinding[] = [];
  for (const [name, instance] of enabled) {
    const manifest = manifests.get(name);
    for (const required of manifest?.requires ?? []) {
      const providers = (target: string): readonly string[] =>
        target === CORE_TARGET
          ? coreProvides
          : (manifests.get(target)?.provides ?? []).map((p) => p.interface);
      const compatible = (target: string): boolean =>
        providers(target).some((p) =>
          interfaceSatisfies(p, required.interface),
        );
      const explicit = instance.bind?.[required.slot];
      if (explicit !== undefined) {
        if (explicit === name) {
          errors.push({
            code: "INPUT_INVALID",
            message: `${name}.${required.slot} is bound to itself ("${name}"); a block cannot be its own provider`,
            retry: "never",
            repair: `bind ${name}.${required.slot} to another instance or to ${CORE_TARGET}, or remove the binding`,
          });
        } else if (
          explicit !== CORE_TARGET &&
          !enabled.some(([n]) => n === explicit)
        ) {
          errors.push({
            code: "PROVIDER_MISSING",
            message: `${name}.${required.slot} is bound to "${explicit}", which is not an enabled instance`,
            retry: "never",
          });
        } else if (!compatible(explicit)) {
          errors.push({
            code: "INTERFACE_INCOMPATIBLE",
            message: `${name}.${required.slot} needs ${required.interface}; "${explicit}" provides ${providers(explicit).join(", ") || "nothing"}`,
            retry: "never",
          });
        } else {
          bindings.push({
            instance: name,
            slot: required.slot,
            interface: required.interface,
            provider: explicit,
          });
        }
        continue;
      }
      const candidates = [
        CORE_TARGET,
        ...enabled.map(([n]) => n).filter((n) => n !== name),
      ].filter(compatible);
      const [only] = candidates;
      if (candidates.length === 1 && only !== undefined) {
        bindings.push({
          instance: name,
          slot: required.slot,
          interface: required.interface,
          provider: only,
        });
      } else if (candidates.length > 1) {
        errors.push({
          code: "BINDING_AMBIGUOUS",
          message: `${name}.${required.slot} (${required.interface}) has several providers: ${candidates.join(", ")}`,
          retry: "never",
          repair: `bind it: blocks.${name}.bind: { ${required.slot}: <instance> }`,
        });
      } else if (required.optional !== true) {
        errors.push({
          code: "PROVIDER_MISSING",
          message: `${name}.${required.slot} needs ${required.interface} and nothing in this config provides it`,
          retry: "never",
        });
      }
    }
  }

  errors.push(...bindingCircleErrors(bindings));

  return errors.length === 0
    ? { ok: true, composition: { operations, bindings } }
    : { ok: false, errors };
}

function bindingCircleErrors(bindings: readonly SlotBinding[]): ForgeError[] {
  const edges = new Map<string, Set<string>>();
  const ensure = (node: string): Set<string> => {
    const targets = edges.get(node);
    if (targets !== undefined) return targets;
    const created = new Set<string>();
    edges.set(node, created);
    return created;
  };
  for (const binding of bindings) {
    if (
      binding.provider === CORE_TARGET ||
      binding.provider === binding.instance
    ) {
      continue;
    }
    ensure(binding.instance).add(binding.provider);
    ensure(binding.provider);
  }
  const sortedEdges = new Map<string, readonly string[]>(
    [...edges.entries()].map(([node, targets]) => [node, [...targets].sort()]),
  );
  const cycles: string[][] = [];
  const seen = new Set<string>();
  for (const start of [...sortedEdges.keys()].sort()) {
    const path: string[] = [start];
    const inPath = new Set<string>([start]);
    const stack: {
      node: string;
      neighbors: readonly string[];
      index: number;
    }[] = [{ node: start, neighbors: sortedEdges.get(start) ?? [], index: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame === undefined) break;
      if (frame.index >= frame.neighbors.length) {
        stack.pop();
        path.pop();
        inPath.delete(frame.node);
        continue;
      }
      const neighbor = frame.neighbors[frame.index];
      frame.index += 1;
      if (neighbor === undefined) continue;
      if (neighbor === start) {
        if (path.length >= 2) {
          const cycle = [...path];
          const key = cycle.join("\0");
          if (!seen.has(key)) {
            seen.add(key);
            cycles.push(cycle);
          }
        }
      } else if (neighbor > start && !inPath.has(neighbor)) {
        path.push(neighbor);
        inPath.add(neighbor);
        stack.push({
          node: neighbor,
          neighbors: sortedEdges.get(neighbor) ?? [],
          index: 0,
        });
      }
    }
  }
  cycles.sort((a, b) => a.join(" -> ").localeCompare(b.join(" -> ")));
  return cycles.map((cycle) => {
    const [first] = cycle;
    return {
      code: "INPUT_INVALID",
      message: `binding circle: ${[...cycle, first ?? ""].join(" -> ")}; blocks in a circle cannot provide for each other`,
      retry: "never",
      repair: `break the circle by binding one of ${cycle.join(", ")} to a provider outside the circle`,
    };
  });
}

/**
 * Check that a block providing an interface under a noun declares every verb of that interface with
 * the same context, lease mode, idempotence and access.
 */
export function checkProvidedInterface(
  manifest: BlockManifest,
  provided: string,
  noun: string,
  doc: InterfaceDocument,
): readonly string[] {
  const provision = parseInterfaceVersionRef(provided);
  if (provision === undefined || provision.id !== doc.id) {
    return [`${provided} does not name the interface ${doc.id}`];
  }
  const problems: string[] = [];
  for (const [verb, expected] of Object.entries(doc.operations)) {
    const op = `${noun}.${verb}`;
    const declared = manifest.operations[op];
    if (declared === undefined) {
      problems.push(`${op} is missing`);
      continue;
    }
    if (declared.context !== expected.context) {
      problems.push(
        `${op} declares context ${declared.context}; ${doc.id} needs ${expected.context}`,
      );
    }
    if (declared.leaseMode !== expected.leaseMode) {
      problems.push(
        `${op} declares lease mode ${String(declared.leaseMode)}; ${doc.id} needs ${String(expected.leaseMode)}`,
      );
    }
    if (declared.idempotent !== expected.idempotent) {
      problems.push(
        `${op} declares idempotent ${String(declared.idempotent)}; ${doc.id} needs ${String(expected.idempotent)}`,
      );
    }
    const writes = declared.effects.includes(`${noun}:write`);
    if (writes !== (expected.access === "write")) {
      problems.push(
        `${op} must ${expected.access === "write" ? "" : "not "}declare ${noun}:write`,
      );
    }
  }
  return problems;
}
