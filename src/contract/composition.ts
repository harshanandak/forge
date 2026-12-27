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
import { cliOperation, renamedOperation } from "./mcp.ts";
import {
  CORE_NOUNS,
  SURFACE_NOUNS,
  nounCollisions,
  parseOperationName,
} from "./naming.ts";
import { operationTimeoutProblems } from "./operation-timeouts.ts";
import { closestNames, escapePointer } from "./schema.ts";
import { formatConfigProblem } from "./input-error.ts";
import {
  interfaceSatisfies,
  parseInterfaceRef,
  parseInterfaceVersionRef,
} from "./version.ts";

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
    const errors: ForgeError[] = Object.keys(instance.bind ?? {})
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
    const declaredNouns = [
      ...new Set(
        Object.keys(manifest.operations)
          .map((o) => parseOperationName(o)?.noun)
          .filter((n) => n !== undefined),
      ),
    ];
    for (const key of Object.keys(instance.rename ?? {})) {
      if (!declaredNouns.includes(key)) {
        const nearest = closestNames(key, declaredNouns);
        errors.push({
          pointer: `/blocks/${escapePointer(name)}/rename/${escapePointer(key)}`,
          code: "INPUT_INVALID",
          message: `blocks.${name}.rename names the noun "${key}", which block "${manifest.id}" does not declare`,
          retry: "never",
          repair: `rename one of: ${(nearest.length ? nearest : declaredNouns).join(", ")}`,
        });
      }
    }
    return errors;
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
  reservedOperations: readonly string[] = [],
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
  const names = new Set([
    ...operations.keys(),
    ...reservedOperations,
    ...CORE_NOUNS,
    ...SURFACE_NOUNS,
  ]);
  for (const operation of operations.values())
    names.add(cliOperation(operation));
  for (const { instance, declaration } of operations.values()) {
    for (const former of declaration.formerly ?? []) {
      const alias = renamedOperation(former, config.blocks[instance]?.rename);
      const clash = [...names].find(
        (name) =>
          name === alias ||
          name.startsWith(alias + ".") ||
          alias.startsWith(name + "."),
      );
      if (clash !== undefined) {
        errors.push({
          code: "NOUN_COLLISION",
          message: `Former name collision: ${alias} conflicts with ${clash}`,
          retry: "never",
        });
      }
      names.add(alias);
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

  const { bindings, problems } = resolveBindings(
    config,
    manifests,
    coreProvides,
  );
  errors.push(...problems);
  return errors.length === 0
    ? { ok: true, composition: { operations, bindings } }
    : { ok: false, errors };
}

export function resolveBindings(
  config: ConfigDocument,
  manifests: ReadonlyMap<string, BlockManifest>,
  coreProvides?: readonly string[],
): { bindings: SlotBinding[]; problems: ForgeError[] } {
  const errors: ForgeError[] = [];
  const enabled = Object.entries(config.blocks).filter(
    ([, instance]) => instance.enabled !== false,
  );
  const bindings: SlotBinding[] = [];
  for (const [name, instance] of enabled) {
    const manifest = manifests.get(name);
    for (const required of manifest?.requires ?? []) {
      const providers = (target: string): readonly string[] =>
        target === CORE_TARGET
          ? (coreProvides ?? [])
          : (manifests.get(target)?.provides ?? []).map((p) => p.interface);
      const compatible = (target: string): boolean =>
        providers(target).some((p) =>
          interfaceSatisfies(p, required.interface),
        );
      const listCandidates = () =>
        [
          CORE_TARGET,
          ...enabled.map(([n]) => n).filter((n) => n !== name),
        ].filter(compatible);
      const explicit = instance.bind?.[required.slot];
      if (
        coreProvides === undefined &&
        (explicit === undefined ||
          explicit === CORE_TARGET ||
          (enabled.some(([n]) => n === explicit) && !manifests.has(explicit)))
      )
        continue;
      if (explicit !== undefined) {
        if (explicit === name && explicit !== CORE_TARGET) {
          errors.push({
            code: "INPUT_INVALID",
            message: `${name}.${required.slot} is bound to itself ("${name}"); a block cannot be its own provider`,
            retry: "never",
            repair: `bind ${name}.${required.slot} to ${listCandidates().join(" or ") || "another provider"}, or remove the binding`,
          });
        } else if (
          explicit !== CORE_TARGET &&
          !enabled.some(([n]) => n === explicit)
        ) {
          const candidates = listCandidates();
          errors.push({
            code: "PROVIDER_MISSING",
            message: `${name}.${required.slot} is bound to "${explicit}", which is not an enabled instance`,
            retry: "never",
            repair:
              candidates.length > 0
                ? `bind to one of: ${candidates.join(", ")}, or enable "${explicit}"`
                : `enable "${explicit}" or remove blocks.${name}.bind.${required.slot}`,
          });
        } else if (!compatible(explicit)) {
          const candidates = listCandidates();
          errors.push({
            code: "INTERFACE_INCOMPATIBLE",
            message: `${name}.${required.slot} needs ${required.interface}; "${explicit}" provides ${providers(explicit).join(", ") || "nothing"}`,
            retry: "never",
            repair:
              candidates.length > 0
                ? `bind to one of: ${candidates.join(", ")}`
                : `remove blocks.${name}.bind.${required.slot}`,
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
      const candidates = listCandidates();
      const [only] = candidates;
      if (candidates.length === 1 && only === CORE_TARGET) {
        bindings.push({
          instance: name,
          slot: required.slot,
          interface: required.interface,
          provider: CORE_TARGET,
        });
      } else if (candidates.length === 1 && only !== undefined) {
        if (required.optional !== true) {
          errors.push({
            code: "PROVIDER_MISSING",
            message: `${name}.${required.slot} needs ${required.interface}; "${only}" provides it, but non-core providers must be bound explicitly`,
            retry: "never",
            repair: `blocks.${name}.bind: { ${required.slot}: ${JSON.stringify(only)} }`,
          });
        }
      } else if (candidates.length > 1) {
        errors.push({
          code: "BINDING_AMBIGUOUS",
          message: `${name}.${required.slot} (${required.interface}) has several providers: ${candidates.join(", ")}`,
          retry: "never",
          repair: `bind it: blocks.${name}.bind: { ${required.slot}: <instance> }`,
        });
      } else if (required.optional !== true) {
        const req = parseInterfaceRef(required.interface);
        const otherMajors =
          req === undefined
            ? []
            : enabled
                .map(([n]) => n)
                .filter((n) => n !== name)
                .flatMap((target) =>
                  providers(target)
                    .filter((p) => {
                      const prov = parseInterfaceVersionRef(p);
                      return (
                        prov !== undefined &&
                        prov.id === req.id &&
                        prov.version.major !== req.major
                      );
                    })
                    .map((p) => `${target} provides ${p}`),
                );
        errors.push({
          code: "PROVIDER_MISSING",
          message:
            otherMajors.length === 0
              ? `${name}.${required.slot} needs ${required.interface} and nothing in this config provides it`
              : `${name}.${required.slot} needs ${required.interface}, but only another major version is enabled: ${otherMajors.join(", ")}`,
          retry: "never",
        });
      }
    }
  }

  errors.push(...bindingCircleErrors(bindings));

  return { bindings, problems: errors };
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function shortestCircle(
  members: ReadonlySet<string>,
  adj: ReadonlyMap<string, readonly string[]>,
): string[] {
  const root = [...members].reduce((a, b) => (b < a ? b : a));
  const prev = new Map<string, string>();
  const queue = [root];
  for (const cur of queue) {
    for (const next of adj.get(cur) ?? []) {
      if (!members.has(next)) continue;
      if (next === root) {
        const cycle: string[] = [];
        for (let n: string | undefined = cur; n !== undefined; n = prev.get(n))
          cycle.push(n);
        return cycle.reverse();
      }
      if (!prev.has(next)) {
        prev.set(next, cur);
        queue.push(next);
      }
    }
  }
  return [root];
}

function bindingCircleErrors(bindings: readonly SlotBinding[]): ForgeError[] {
  const edges = new Map<string, Set<string>>();
  for (const { instance, provider } of bindings) {
    if (provider === CORE_TARGET || provider === instance) continue;
    const targets = edges.get(instance) ?? new Set<string>();
    edges.set(instance, targets.add(provider));
    if (!edges.has(provider)) edges.set(provider, new Set());
  }
  const adj = new Map([...edges].map(([k, v]) => [k, [...v].sort(byName)]));
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const cycles: string[][] = [];
  const lower = (node: string, value: number): void => {
    low.set(node, Math.min(low.get(node) ?? value, value));
  };
  const visit = (node: string): { node: string; next: number } => {
    const id = idx.size;
    idx.set(node, id);
    low.set(node, id);
    stack.push(node);
    onStack.add(node);
    return { node, next: 0 };
  };
  for (const start of [...adj.keys()].sort(byName)) {
    if (idx.has(start)) continue;
    const dfs = [visit(start)];
    for (let top = dfs.at(-1); top !== undefined; top = dfs.at(-1)) {
      const target = adj.get(top.node)?.[top.next++];
      if (target !== undefined) {
        const targetIdx = idx.get(target);
        if (targetIdx === undefined) dfs.push(visit(target));
        else if (onStack.has(target)) lower(top.node, targetIdx);
        continue;
      }
      dfs.pop();
      const parent = dfs.at(-1)?.node;
      const topLow = low.get(top.node);
      if (parent !== undefined && topLow !== undefined) lower(parent, topLow);
      if (topLow !== idx.get(top.node)) continue;
      const members = new Set<string>();
      for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
        onStack.delete(node);
        members.add(node);
        if (node === top.node) break;
      }
      if (members.size > 1) cycles.push(shortestCircle(members, adj));
    }
  }
  return cycles
    .sort((a, b) => byName(a.join(" -> "), b.join(" -> ")))
    .map((cycle) => ({
      code: "INPUT_INVALID",
      message: `binding circle: ${[...cycle, cycle[0] ?? ""].join(" -> ")}; blocks in a circle cannot provide for each other`,
      retry: "never",
      repair: `break the circle by binding one of ${cycle.join(", ")} to a provider outside the circle`,
    }));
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
  if (provision === undefined || provided !== `${doc.id}@${doc.version}`) {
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
