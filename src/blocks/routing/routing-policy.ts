import {
  closed,
  list,
  type ConfigProblem,
} from "../../contract/config-schema.ts";
import {
  validateWithSchema,
  type SchemaObject,
} from "../../contract/schema.ts";
import { QUOTA_POOL_KEY_MAX_LENGTH } from "./quota-pace.ts";

const name = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" };
const text = { type: "string", pattern: "\\S" };
const effort = { enum: ["low", "medium", "high", "xhigh"] };
const options: Record<Provider, SchemaObject> = {
  codex: closed({
    reasoningEffort: effort,
    serviceTier: { enum: ["priority", "flex", "default"] },
  }),
  claude: closed({ effort: { enum: ["low", "medium", "high", "max"] } }),
  opencode: closed({ variant: effort }),
  antigravity: closed({ thought_level: effort }),
  acpRegistry_devin: closed({
    mode: { enum: ["accept-edits", "plan"] },
    speed: { enum: ["standard", "fast"] },
  }),
  pi: closed({}),
};
const provider = { enum: Object.keys(options) };
const scope = {
  ...closed({ user: name, zoneOrOrg: name, project: name }),
  minProperties: 1,
};
const route = { target: name, scope };
const FABLE_MODEL = /fable/i;
const target = {
  account: name,
  provider,
  model: text,
  options: { type: "object" },
  fallbacks: list(name),
  pool: { type: "string", minLength: 1, maxLength: QUOTA_POOL_KEY_MAX_LENGTH },
  explicitOnly: { type: "boolean" },
};
const mapOf = (entry: SchemaObject) => ({
  type: "object",
  propertyNames: name,
  additionalProperties: entry,
  maxProperties: 512,
});
const legacyTarget = closed(
  {
    providerInstanceId: provider,
    account: name,
    model: text,
    effort,
    variant: effort,
  },
  ["providerInstanceId", "model"],
);
const matrixRow = {
  anyOf: [
    closed({ role: name, ...route }, ["role", "target"]),
    closed({ role: name, ...target, effort }, ["role", "provider", "model"]),
  ],
};
const temporary = closed(
  {
    id: name,
    role: name,
    ...route,
    until: { type: "string", format: "date-time" },
    reason: text,
  },
  ["id", "role", "target", "until"],
);
const routingSchema = {
  ...closed(
    {
      schemaVersion: { const: "forge.routing-policy/2" },
      providers: closed({
        default: provider,
        disabled: list(provider),
        ...Object.fromEntries(
          Object.keys(options).map((key) => [
            key,
            closed({ enabled: { type: "boolean" } }, ["enabled"]),
          ]),
        ),
      }),
      bannedModels: { ...list(text), maxItems: 512 },
      roles: { type: "object" },
      targets: mapOf({
        anyOf: [closed(target, ["provider", "model"]), legacyTarget],
      }),
      tiers: closed(
        { matrix: { type: "array", items: matrixRow, maxItems: 512 } },
        ["matrix"],
      ),
      temporary: list(temporary),
    },
    ["schemaVersion", "providers", "roles"],
  ),
  if: {
    anyOf: [
      { required: ["targets"] },
      { required: ["tiers"] },
      { required: ["temporary"] },
    ],
  },
  then: { properties: { roles: mapOf(closed(route, ["target"])) } },
  else: {
    properties: {
      roles: mapOf(closed({ provider, model: text }, ["provider"])),
    },
  },
};

import type {
  Provider,
  Target,
  Override,
  Routes,
  MatrixRow,
  RoutingPolicy,
} from "../../contract/routing.ts";
export type { RoutingPolicy } from "../../contract/routing.ts";
type LegacyTarget = {
  providerInstanceId: Provider;
  account?: string;
  model: string;
  effort?: string;
  variant?: string;
};
type Input = {
  bannedModels?: string[];
  targets?: Record<string, Target | LegacyTarget>;
  temporary?: readonly Override[];
  roles: Routes["roles"];
  tiers?: { matrix: MatrixRow[] };
  providers: Partial<Record<Provider, { enabled: boolean }>> & {
    disabled?: Provider[];
  };
};
export function activeTemporary(
  policy: Routes,
  now: number,
): readonly Override[] {
  return policy.temporary.filter((entry) => Date.parse(entry.until) > now);
}

function effortOptions(
  provider: Provider,
  level: string,
): Record<string, string> {
  if (provider === "claude") return { effort: level };
  if (provider === "antigravity") return { thought_level: level };
  if (provider === "opencode") return { variant: level };
  return { reasoningEffort: level };
}

export function validateRoutingPolicy(
  value: unknown,
  path: string,
): RoutingPolicy | ConfigProblem {
  const unavailable = { available: false } as const;
  const fail = (at: string, message: string): ConfigProblem => ({
    code: "FILE_INVALID",
    path,
    at,
    message,
  });
  const issue = validateWithSchema(routingSchema, value, "redacted")[0];
  if (issue) return fail(issue.pointer, `The ${issue.keyword} rule failed.`);
  const input = value as Input;
  const normalize = (model: string) => model.trim().toLowerCase();
  const bans = new Map<string, number>();
  for (const [i, model] of (input.bannedModels ?? []).entries()) {
    const key = normalize(model);
    if (bans.has(key)) return fail(`/bannedModels/${i}`, "Duplicate model.");
    bans.set(key, i);
  }
  function checkModel(model: string, at: string) {
    const index = bans.get(normalize(model));
    if (index !== undefined)
      return fail(`${at}/model`, `Model banned by /bannedModels/${index}.`);
  }
  if (!input.targets && !input.tiers && !input.temporary) {
    for (const [role, entry] of Object.entries(input.roles)) {
      if ("model" in entry && typeof entry.model === "string") {
        const problem = checkModel(entry.model, `/roles/${role}`);
        if (problem) return problem;
      }
    }
    return unavailable;
  }
  const targets: Record<string, Target> = {};
  for (const [id, entry] of Object.entries(input.targets ?? {})) {
    const problem = checkModel(entry.model, `/targets/${id}`);
    if (problem) return problem;
    if ("provider" in entry) targets[id] = entry;
    else {
      if (!input.tiers || (entry.effort && entry.variant))
        return fail(`/targets/${id}`, "Invalid legacy target.");
      const {
        providerInstanceId: provider,
        model,
        variant,
        effort: level,
      } = entry;
      targets[id] = {
        provider,
        model,
        ...(entry.account === undefined ? {} : { account: entry.account }),
        options: variant
          ? { variant }
          : level
            ? effortOptions(provider, level)
            : {},
      };
    }
  }
  const roles = { ...input.roles };
  const { temporary = [], providers } = input;
  if (input.tiers && Object.keys(roles).length)
    return fail("/tiers", "Matrix bindings require empty roles.");
  for (const [i, row] of (input.tiers?.matrix ?? []).entries()) {
    const at = `/tiers/matrix/${i}`;
    if (Object.hasOwn(roles, row.role)) return fail(at, "Duplicate role.");
    if ("target" in row) {
      const { role, ...binding } = row;
      roles[role] = binding;
    } else {
      const problem = checkModel(row.model, at);
      if (problem) return problem;
      const { role, effort: level, ...entry } = row;
      const id = `matrix.${role}`;
      if (Object.hasOwn(targets, id)) return fail(at, "Duplicate target.");
      if (level) {
        if (entry.options) return fail(at, "Ambiguous target options.");
        entry.options = effortOptions(entry.provider, level);
      }
      targets[id] = entry;
      roles[role] = { target: id };
    }
  }
  const done = new Set<string>();
  const visiting = new Set<string>();
  function visit(id: string, at: string): ConfigProblem | undefined {
    if (done.has(id)) return;
    if (visiting.has(id) || !Object.hasOwn(targets, id)) {
      return fail(at, visiting.has(id) ? "Fallback cycle." : "Missing target.");
    }
    visiting.add(id);
    for (const [i, next] of (targets[id]?.fallbacks ?? []).entries()) {
      const problem = visit(next, `/targets/${id}/fallbacks/${i}`);
      if (problem) return problem;
    }
    visiting.delete(id);
    done.add(id);
    return undefined;
  }
  for (const [id, entry] of Object.entries(targets)) {
    const at = `/targets/${id}`;
    if (FABLE_MODEL.test(entry.model) && entry.explicitOnly !== true)
      return fail(`${at}/explicitOnly`, "Fable targets must be explicitOnly.");
    if (
      providers.disabled?.includes(entry.provider) ||
      providers[entry.provider]?.enabled === false
    )
      return fail(at + "/provider", "Disabled provider.");
    const problem = validateWithSchema(
      options[entry.provider],
      entry.options ?? {},
      "redacted",
    )[0];
    if (problem)
      return fail(
        at + "/options" + problem.pointer,
        "Invalid provider option.",
      );
    const error = visit(id, at);
    if (error) return error;
  }
  for (const [role, binding] of Object.entries(roles)) {
    const error = visit(binding.target, `/roles/${role}/target`);
    if (error) return error;
  }
  const ids = new Set<string>();
  for (const [i, entry] of temporary.entries()) {
    const at = `/temporary/${i}`;
    if (ids.has(entry.id)) return fail(at + "/id", "Duplicate override.");
    ids.add(entry.id);
    if (!Object.hasOwn(roles, entry.role))
      return fail(at + "/role", "Unknown role.");
    const error = visit(entry.target, at + "/target");
    if (error) return error;
  }
  return Object.keys(roles).length
    ? { available: true, targets, roles, temporary }
    : unavailable;
}
